//! macOS AXAPI back-end.
//!
//! Reads go through `raw::AxElement`; the tree walk, the locator recipes, the
//! pointer gestures and the store of native handles are the shared,
//! platform-neutral modules. Input is sent with `enigo`, one event at a time,
//! and every event is checked first.
//!
//! What a useful element tree needs on macOS:
//!
//!   - **AX trust gate** — an untrusted process gets `kAXErrorAPIDisabled` on
//!     every read, i.e. an empty tree, so reads fail loudly with an actionable
//!     message (and pop the system prompt) instead.
//!   - **Web-a11y activation** — Chromium / WebKit / Electron apps (Cognia's own
//!     WKWebView included) don't publish their web-content tree until an AT
//!     client sets `AXManualAccessibility` / `AXEnhancedUserInterface`.
//!   - **Focused-window root** — `AXWindows[0]` is often an empty helper window;
//!     the walk roots at `AXFocusedWindow` / `AXMainWindow`.
//!   - **Rich nodes** — role, subrole (→ `class_name`), identifier (→
//!     `automation_id`), enabled/focused, a name fallback chain, and geometry
//!     (`AXPosition`/`AXSize` → `bounding_rect`).
//!
//! `get_focus` asks System Events through `osascript`, cached for 250ms, because
//! it also has to answer without the Accessibility grant.

pub(crate) mod background;
#[cfg(feature = "tauri-host")]
pub(crate) mod dictation;
pub(crate) mod locator;
mod observer;
pub(crate) mod raw;
pub(crate) mod screen_capture;
pub(crate) mod window_server;

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use enigo::{Direction, Enigo, Keyboard, Mouse, Settings};
use objc2::rc::autoreleasepool;
use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
use once_cell::sync::Lazy;

use crate::automation::backend::{
    validate_live_element, validate_live_surface, ActionTargetContext, ApplicationScreenshot,
    AutomationBackend, FrontWindow, NativeDelivery, NativeDeliveryError, SelectionPreflight,
    SemanticAction, TargetActionKind, WindowHint,
};
use crate::automation::background::{denied, WindowFacts};
use crate::automation::platform::shared::element_locator;
use crate::automation::platform::shared::keyboard;
use crate::automation::platform::shared::keymap::{parse_chord, KeyToken, Modifier, NamedKey};
use crate::automation::platform::shared::launch::{Launches, StartedProcess};
use crate::automation::platform::shared::pointer::{self, PointerDevice};
use crate::automation::platform::shared::retained::{LastMatch, RetainedElements};
use crate::automation::platform::shared::screenshot;
use crate::automation::platform::shared::tree_shape::{self, CollectedTree, TreeBudget};
use crate::automation::policy::{evaluate_hard_target, Decision, HardTargetFacts};
use crate::automation::record::desktop::snapshot_windows;
use crate::automation::record::scope::WindowSnapshot;
use crate::automation::selection::{build_text_selection, TextSelectionSnapshot};
use crate::automation::session::{
    only_instance, AppLocator, ResolvedApplication, UiAction, UiSurface,
};
use crate::automation::types::*;

use raw::AxElement;

#[derive(Default)]
pub struct AxBackend {
    /// The one observer thread, started on the first subscription and stopped
    /// when the last one goes away. Interior mutability because the trait takes
    /// `&self`; nothing here awaits, so no guard ever crosses a suspend point.
    events: Mutex<Option<observer::AxObserverHandle>>,
    subscriptions: observer::Subscriptions,
    elements: Mutex<RetainedElements<AxElement>>,
    /// The window server's number for a window element.
    numbered_window: Mutex<LastMatch<AxElement, u32>>,
    capture_stream: Mutex<Option<screen_capture::ActiveWindowCapture>>,
    launches: Launches<Opening>,
    next_subscription: AtomicU64,
}

/// What became of `open`, which ends as soon as the system has started the
/// application or refused to.
struct Opening(Arc<OnceLock<Option<String>>>);

impl Opening {
    fn run(mut command: Command) -> Result<Self> {
        let child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| AutomationError::BackendError {
                message: format!("launch application: {error}"),
            })?;
        let ended = Arc::new(OnceLock::new());
        std::thread::spawn({
            let ended = ended.clone();
            move || {
                let _ = ended.set(match child.wait_with_output() {
                    Ok(output) if output.status.success() => None,
                    Ok(output) => Some(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
                    Err(error) => Some(error.to_string()),
                });
            }
        });
        Ok(Self(ended))
    }
}

impl StartedProcess for Opening {
    fn is_running(&mut self) -> bool {
        self.0.get().is_none()
    }

    fn refusal(&mut self) -> Option<String> {
        self.0.get().cloned().flatten()
    }
}

impl AxBackend {
    /// The window server's number for the window `element` is.
    fn window_number(&self, process_id: u32, element: &AxElement) -> Result<u32> {
        self.numbered_window.lock().map_err(poisoned)?.get_or_find(
            |window, _| raw::same_element(window, element),
            || {
                let frame = raw::read_rect(element).ok_or(AutomationError::StaleElement)?;
                let title = element.title();
                let number = window_server::number_of(process_id, title.as_deref(), frame)?;
                Ok((element.clone(), number))
            },
        )
    }

    /// The observed window, if it is still there, and where it is now.
    fn bound_window(&self, target: &ActionTargetContext<'_>) -> Result<(AxElement, UiSurface)> {
        let id = target
            .surface
            .window_id
            .and_then(|id| u32::try_from(id).ok())
            .ok_or(AutomationError::StaleElement)?;
        let window = window_server::window(id)
            .filter(|window| window.process_id == target.app.process_id && window.on_screen)
            .ok_or(AutomationError::StaleElement)?;
        let root = self.resolve_element(&target.root.element_ref)?;
        if self.window_number(target.app.process_id, &root)? != id
            || raw::read_rect(&root) != Some(window.bounds)
        {
            return Err(AutomationError::StaleElement);
        }
        let (display_id, scale_factor) = window_server::display_for(window.bounds)?;
        let surface = UiSurface {
            window_id: target.surface.window_id,
            display_id: Some(display_id),
            logical_bounds: window.bounds,
            scale_factor,
            ..target.surface.clone()
        };
        Ok((root, surface))
    }

    pub fn new() -> std::result::Result<Self, String> {
        Ok(Self::default())
    }

    /// The window of an application with this window server number.
    fn numbered_window(&self, app: &AxElement, process_id: u32, number: u32) -> Result<AxElement> {
        app.windows()
            .unwrap_or_default()
            .into_iter()
            .find(|window| self.window_number(process_id, window).ok() == Some(number))
            .ok_or(AutomationError::ElementNotFound)
    }

    /// Read `root`, or the application's current window without one.
    fn read_tree_for_application(
        &self,
        pid: u32,
        process_name: Option<&str>,
        root: Option<AxElement>,
        budget: TreeBudget,
        startup_wait: Duration,
    ) -> Result<CollectedTree> {
        screen_off_prepare(pid)?;
        let app = AxElement::application(pid);
        raw::set_messaging_timeout(&app, 0.25);
        raw::activate_web_a11y(&app);
        let deadline = Instant::now() + startup_wait;
        while !raw::has_visible_windows(&app) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        let root = root.unwrap_or_else(|| raw::resolve_window_root(&app));
        let mut read = Vec::new();
        let tree = {
            let read = std::cell::RefCell::new(&mut read);
            let elements = std::cell::RefCell::new(self.elements.lock().map_err(poisoned)?);
            tree_shape::walk_tree(
                &root,
                budget,
                &|element| {
                    let mut info = ax_element_to_info(element, Some(pid), process_name);
                    let reference = elements.borrow_mut().mint();
                    info.element_ref = ElementRef(reference.clone());
                    read.borrow_mut().push((reference, element.clone()));
                    info
                },
                &raw::read_children_page,
            )
        };
        self.elements
            .lock()
            .map_err(poisoned)?
            .insert_snapshot(read);
        Ok(tree)
    }

    /// Resolve a ref to a live element: the retained handle it was handed out
    /// with, or the control its locator recipe still describes. The recipe is
    /// what makes a picked element usable after the handle is gone and after a
    /// restart. A ref from a tree read has none, so once its handle is gone it is
    /// stale and never means a replacement control.
    fn resolve_element(&self, element_ref: &ElementRef) -> Result<AxElement> {
        let retained = self.elements.lock().map_err(poisoned)?.get(&element_ref.0);
        let element = match retained {
            Some(element) => element,
            None => element_locator::ElementLocator::decode(&element_ref.0)
                .and_then(locator::in_current_process)
                .ok_or(AutomationError::StaleElement)
                .and_then(|recipe| locator::resolve_locator(&recipe))?,
        };
        screen_off_element(&element)?;
        Ok(element)
    }

    fn retain(&self, element: AxElement) -> Result<ElementRef> {
        let mut elements = self.elements.lock().map_err(poisoned)?;
        Ok(ElementRef(elements.insert_loose(element)))
    }
}

impl Drop for AxBackend {
    fn drop(&mut self) {
        // The worker rebuilds its backend after a panic. Without this, every
        // panic would strand another live observer thread.
        let _ = self.events.lock().map(|mut slot| slot.take());
    }
}

impl AutomationBackend for AxBackend {
    fn input_focus(&self, app: &ResolvedApplication) -> Result<Option<ElementRef>> {
        raw::focused_ui_element(&AxElement::application(app.process_id))
            .map(|element| self.retain(element))
            .transpose()
    }

    fn validate_action_target(
        &self,
        target: &ActionTargetContext<'_>,
        kind: TargetActionKind,
    ) -> Result<()> {
        let (window, live_surface) = self.bound_window(target)?;
        let element = target
            .element
            .map(|expected| {
                let element = self.resolve_element(&expected.element_ref)?;
                if !raw::belongs_to_window(&element, &window) {
                    return Err(AutomationError::StaleElement);
                }
                let live = ax_element_to_info(
                    &element,
                    Some(target.app.process_id),
                    Some(&target.app.display_name),
                );
                validate_live_element(expected, &live, kind)?;
                if kind == TargetActionKind::Pointer && expected.bounding_rect != live.bounding_rect
                {
                    return Err(AutomationError::StaleElement);
                }
                Ok(element)
            })
            .transpose()?;
        let focused = raw::focused_ui_element(&AxElement::application(target.app.process_id));
        let hit = if kind == TargetActionKind::Pointer {
            let point = target.point.ok_or(AutomationError::StaleElement)?;
            let hit = raw::element_at_position(point.x as f32, point.y as f32)
                .ok_or(AutomationError::StaleElement)?;
            if !raw::belongs_to_window(&hit, &window)
                || element
                    .as_ref()
                    .is_some_and(|expected| !raw::is_descendant_or_same(&hit, expected))
            {
                return Err(AutomationError::PermissionDenied {
                    reason: "pointer target is occluded by another window or control".into(),
                });
            }
            Some(hit)
        } else {
            None
        };
        let policy_element = hit.as_ref().or(element.as_ref()).or(focused.as_ref());
        let live_title = window.title();
        if let Decision::Deny { reason } = evaluate_hard_target(HardTargetFacts {
            bundle_id: target.app.bundle_id.as_deref(),
            process_name: Some(&target.app.display_name),
            window_title: live_title.as_deref(),
            target_url: policy_element.and_then(raw::web_area_url).as_deref(),
        }) {
            return Err(AutomationError::PermissionDenied { reason });
        }
        crate::automation::execution::check_live_window(&target.app.display_name, live_title)?;
        if matches!(kind, TargetActionKind::Pointer | TargetActionKind::Keyboard) {
            validate_live_surface(target.surface, &live_surface)?;
            if raw::system_wide_focused_pid() != Some(target.app.process_id)
                || !raw::belongs_to_focused_window(&window, target.app.process_id)
            {
                return Err(AutomationError::PermissionDenied {
                    reason: "synthetic input requires the observed window to remain foreground"
                        .into(),
                });
            }
        }
        if kind == TargetActionKind::Keyboard {
            let expected = match element {
                Some(element) => element,
                None => {
                    self.resolve_element(target.input_focus.ok_or(AutomationError::StaleElement)?)?
                }
            };
            let focused = focused.ok_or(AutomationError::StaleElement)?;
            if !raw::same_element(&expected, &focused) {
                return Err(AutomationError::PermissionDenied { reason: "keyboard target is not the observed focused control; focus it explicitly and observe again".into() });
            }
        }
        Ok(())
    }

    fn focus_action_target(&self, target: &ActionTargetContext<'_>) -> NativeDelivery {
        let (window, _) = self.bound_window(target)?;
        let element = target
            .element
            .map(|e| self.resolve_element(&e.element_ref))
            .transpose()?
            .unwrap_or_else(|| window.clone());
        // The calls below also check this, but report it as an AX error.
        crate::automation::execution::checkpoint()?;
        let refused = |step: &'static str| {
            move |error: i32| {
                NativeDeliveryError::after_dispatch(AutomationError::BackendError {
                    message: format!("{step} failed: {error}"),
                })
            }
        };
        autoreleasepool(|_| {
            raw::activate_application(&AxElement::application(target.app.process_id))
                .map_err(refused("AXFrontmost"))?;
            raw::perform_action(&window, "AXRaise").map_err(refused("AXRaise"))?;
            if !raw::same_element(&element, &window) {
                raw::focus_element(&element).map_err(refused("AXFocused"))?;
            }
            wait_for_focus(target.app.process_id, &window, &element, |_| true)
                .map_err(NativeDeliveryError::after_dispatch)
        })
    }

    fn deliver_synthetic(
        &self,
        target: &ActionTargetContext<'_>,
        action: &UiAction,
    ) -> NativeDelivery {
        let generation = screen_off_input_generation()?;
        let guard = |context: &ActionTargetContext<'_>, kind| {
            screen_off_input_continues(generation)?;
            self.validate_action_target(context, kind)
        };
        let guard_pointer = |point: Point, held: bool| {
            screen_off_point(point)?;
            guard(
                &ActionTargetContext {
                    point: Some(point),
                    // A dragged control travels with the pointer.
                    element: if held { None } else { target.element },
                    ..*target
                },
                TargetActionKind::Pointer,
            )
        };
        let at = || target.point.ok_or(AutomationError::StaleElement);
        let mut enigo = enigo_new()?;
        match action {
            UiAction::TypeText { text } => keyboard::type_text(
                text,
                Duration::ZERO,
                || guard(target, TargetActionKind::Keyboard),
                |character| {
                    enigo
                        .text(character.encode_utf8(&mut [0; 4]))
                        .map_err(input_err("type_text"))
                },
                sleep,
            ),
            UiAction::PressKey { chord } => {
                let keys = parse_chord(&chord.0)
                    .map_err(backend_error)?
                    .iter()
                    .map(|token| match token {
                        KeyToken::Modifier(modifier) => modifier_to_enigo(*modifier),
                        KeyToken::Named(named) => named_to_enigo(*named),
                        KeyToken::Char(character) => enigo::Key::Unicode(*character),
                    })
                    .collect::<Vec<_>>();
                keyboard::press_chord(
                    &mut enigo,
                    &keys,
                    || guard(target, TargetActionKind::Keyboard),
                    |enigo, key| {
                        enigo
                            .key(*key, Direction::Press)
                            .map_err(input_err("key press"))
                    },
                    |enigo, key| {
                        enigo
                            .key(*key, Direction::Release)
                            .map_err(input_err("key release"))
                    },
                )
            }
            UiAction::Click { button, count } => {
                let device = EnigoPointer(enigo);
                pointer::click(device, at()?, *button, *count, guard_pointer, sleep)
            }
            UiAction::Scroll { opts } => {
                pointer::scroll(EnigoPointer(enigo), at()?, *opts, guard_pointer, sleep)
            }
            UiAction::Drag { to, opts } => {
                pointer::drag(EnigoPointer(enigo), at()?, *to, opts, guard_pointer, sleep)
            }
            _ => Err(AutomationError::UnsupportedPlatform.into()),
        }
    }

    fn semantic_click(
        &self,
        element: &ElementRef,
        button: Option<MouseButton>,
        count: Option<u32>,
    ) -> NativeDelivery {
        if !pointer::native_click_eligible(button, count) {
            return Err(AutomationError::UnsupportedPlatform.into());
        }
        self.semantic_action(element, &SemanticAction::Invoke)
    }

    fn semantic_action(&self, element: &ElementRef, action: &SemanticAction<'_>) -> NativeDelivery {
        let element = self.resolve_element(element)?;
        // The calls below also check this, but report it as an AX error.
        crate::automation::execution::checkpoint()?;
        match action {
            SemanticAction::Invoke
            | SemanticAction::Toggle
            | SemanticAction::Select
            | SemanticAction::ExpandCollapse => raw::perform_action(&element, "AXPress"),
            SemanticAction::ScrollIntoView => raw::perform_action(&element, "AXScrollToVisible"),
            SemanticAction::SetValue(value) => raw::set_string_value(&element, "AXValue", value),
            SemanticAction::SelectText { start, end } => {
                raw::set_selected_text_range(&element, *start, *end)
            }
        }
        .map_err(semantic_error)
    }

    fn capabilities(&self) -> Capabilities {
        let strict = background::available();
        Capabilities {
            operations: OperationCapabilities {
                strict_background_window: strict.then_some(1),
                strict_background_window_slots: strict
                    .then_some(crate::automation::background::WINDOW_SLOTS),
                strict_background_window_find: (strict && background::find_available())
                    .then_some(1),
                app_sessions: true,
                window_op: false,
                element_click: true,
                element_scroll: true,
                invoke_patterns: vec![
                    "invoke",
                    "toggle",
                    "selectionItem",
                    "value",
                    "text",
                    "expandCollapse",
                    "scrollItem",
                ]
                .into_iter()
                .map(str::to_string)
                .collect(),
            },
            platform: Platform::Macos,
            has_uia: false,
            has_input_sim: true,
            has_screenshot: true,
            // AXObserver-backed selection/focus notifications (see `observer.rs`).
            has_events: true,
            has_a11y_tree: true,
            has_window_info: true,
            linux_session: None,
            monitors: screenshot::list_monitors(),
        }
    }

    fn get_focus(&self) -> Result<ElementInfo> {
        let snap = read_focused_window()?;
        Ok(focused_to_element_info(&snap))
    }

    fn list_applications(&self) -> Result<Vec<ResolvedApplication>> {
        Ok(running_applications())
    }

    fn resolve_application(
        &self,
        locator: &AppLocator,
        allow_launch: bool,
    ) -> Result<ResolvedApplication> {
        if let Some(app) = find_running_application(locator)? {
            self.launches.seen(&locator.key());
            return Ok(app);
        }
        if !allow_launch {
            return Err(AutomationError::ElementNotFound);
        }
        let mut command = Command::new("/usr/bin/open");
        match locator {
            AppLocator::BundleId { bundle_id } => {
                command.args(["-b", bundle_id]);
            }
            AppLocator::Path { path } => {
                if !std::path::Path::new(path).is_absolute() {
                    return Err(AutomationError::BackendError {
                        message: "application path must be absolute".into(),
                    });
                }
                command.arg(path);
            }
            AppLocator::DisplayName { display_name } => {
                command.args(["-a", display_name]);
            }
        }
        self.launches.start_once(
            &locator.key(),
            || find_running_application(locator),
            || Opening::run(command),
        )
    }

    fn list_windows(&self) -> Vec<WindowSnapshot> {
        snapshot_windows()
    }

    fn read_tree(&self, root: Option<ElementRef>, opts: TreeOpts) -> Result<Vec<ElementInfo>> {
        require_trust()?;
        let (pid, name, root) = match root {
            Some(root) => {
                let element = self.resolve_element(&root)?;
                let pid = raw::element_pid(&element).ok_or(AutomationError::StaleElement)?;
                (pid, AxElement::application(pid).title(), Some(element))
            }
            None => {
                let front = read_focused_window()?;
                let pid = front.pid.ok_or_else(|| AutomationError::BackendError {
                    message: "no frontmost application pid".into(),
                })?;
                (pid, front.process_name, None)
            }
        };
        self.read_tree_for_application(
            pid,
            name.as_deref(),
            root,
            TreeBudget::from_opts(opts.max_depth),
            WINDOW_STARTUP_WAIT,
        )
        .map(|tree| tree.roots)
    }

    fn read_application_tree(
        &self,
        app: &ResolvedApplication,
        window: Option<u32>,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        require_trust()?;
        let root = window
            .map(|number| {
                let application = AxElement::application(app.process_id);
                raw::set_messaging_timeout(&application, 0.25);
                self.numbered_window(&application, app.process_id, number)
            })
            .transpose()?;
        self.read_tree_for_application(
            app.process_id,
            Some(app.display_name.as_str()),
            root,
            TreeBudget::from_opts(opts.max_depth),
            WINDOW_STARTUP_WAIT,
        )
    }

    fn read_post_action_tree(
        &self,
        app: &ResolvedApplication,
        root: &ElementRef,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        require_trust()?;
        let root = self.resolve_element(root)?;
        if root.role().is_none() {
            return Err(AutomationError::StaleElement);
        }
        self.read_tree_for_application(
            app.process_id,
            Some(&app.display_name),
            Some(root),
            // At most one AX messaging timeout. A native call already in
            // progress can still finish after the budget.
            TreeBudget {
                max_duration: Duration::from_millis(250),
                ..TreeBudget::from_opts(opts.max_depth)
            },
            Duration::ZERO,
        )
    }

    fn screenshot_application(
        &self,
        app: &ResolvedApplication,
        window: Option<WindowHint<'_>>,
        opts: ScreenshotOpts,
    ) -> Result<ApplicationScreenshot> {
        let target = match window {
            None => screen_capture::WindowTarget::default(),
            Some(WindowHint::Native(id)) => screen_capture::WindowTarget {
                number: Some(u32::try_from(id).map_err(|_| AutomationError::StaleElement)?),
                ..Default::default()
            },
            Some(WindowHint::Element(observed)) => {
                let element = self.resolve_element(&observed.element_ref)?;
                // An application that publishes no window has itself as the
                // root of its tree, and only a title to go by.
                let number = (element.role().as_deref() == Some("AXWindow"))
                    .then(|| self.window_number(app.process_id, &element))
                    .transpose()?;
                screen_capture::WindowTarget {
                    number,
                    title: observed.window_title.clone().or(observed.name.clone()),
                    bounds: observed.bounding_rect,
                }
            }
        };
        screen_capture::capture_application_window(
            &self.capture_stream,
            app.process_id,
            target,
            &opts,
        )
    }

    fn front_window(&self, process_id: u32) -> Result<FrontWindow> {
        window_server::front_window(process_id)
    }

    fn foreground_process(&self) -> Result<u32> {
        raw::system_wide_focused_pid().ok_or(AutomationError::ElementNotFound)
    }

    fn application_window_binding(
        &self,
        app: &ResolvedApplication,
        window: Option<u32>,
    ) -> Result<ElementInfo> {
        require_trust()?;
        let application = AxElement::application(app.process_id);
        raw::set_messaging_timeout(&application, 0.25);
        let root = match window {
            Some(number) => self.numbered_window(&application, app.process_id, number)?,
            None => raw::resolve_window_root(&application),
        };
        if root.role().as_deref() != Some("AXWindow") {
            return Err(AutomationError::StaleElement);
        }
        let mut info = ax_element_to_info(&root, Some(app.process_id), Some(&app.display_name));
        info.element_ref = self.retain(root)?;
        Ok(info)
    }

    fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        screen_capture::capture_display(&opts)
    }

    fn subscribe_events(&self, f: EventFilter) -> Result<SubscriptionId> {
        if f.kinds.as_ref().is_some_and(Vec::is_empty) {
            return Err(AutomationError::BackendError {
                message: "subscribe_events: kinds must not be empty".into(),
            });
        }
        // The AX observer registers only these two signals. Mixed platform
        // filters still receive the supported subset.
        if f.kinds.as_ref().is_some_and(|kinds| {
            !kinds.iter().any(|kind| {
                matches!(
                    kind,
                    EventKind::FocusChanged | EventKind::TextSelectionChanged
                )
            })
        }) {
            return Err(AutomationError::UnsupportedPlatform);
        }
        // A native capture belongs to the worker. Only a replayable locator can
        // cross to the observer thread, where it is checked against each event.
        let scope = f
            .scope
            .as_ref()
            .map(|reference| {
                let element = self.resolve_element(reference)?;
                let pid = raw::element_pid(&element).ok_or(AutomationError::StaleElement)?;
                let locator = element_locator::ElementLocator::decode(&reference.0)
                    .and_then(locator::in_current_process)
                    .or_else(|| locator::locator_for_element(&element, pid, None))
                    .ok_or(AutomationError::StaleElement)?;
                Ok::<_, AutomationError>(std::sync::Arc::new(locator))
            })
            .transpose()?;
        let id = self.next_subscription.fetch_add(1, Ordering::Relaxed) + 1;
        let mut events = self.events.lock().map_err(poisoned)?;
        if events.is_none() {
            *events = Some(
                observer::AxObserverHandle::install(self.subscriptions.clone())
                    .map_err(|message| AutomationError::BackendError { message })?,
            );
        }
        self.subscriptions.lock().map_err(poisoned)?.insert(
            id,
            observer::Subscription {
                kinds: f.kinds,
                scope,
            },
        );
        Ok(SubscriptionId(id))
    }

    fn unsubscribe(&self, s: SubscriptionId) -> Result<()> {
        let mut events = self.events.lock().map_err(poisoned)?;
        let mut subscriptions = self.subscriptions.lock().map_err(poisoned)?;
        if subscriptions.remove(&s.0).is_none() {
            return Err(AutomationError::BackendError {
                message: format!("unsubscribe: unknown subscription id {}", s.0),
            });
        }
        let empty = subscriptions.is_empty();
        drop(subscriptions);
        if empty {
            // Last one out stops the thread; an idle observer would keep
            // re-targeting on every app switch for nobody.
            events.take();
        }
        Ok(())
    }

    fn cursor_position(&self) -> Result<Point> {
        // A read posts nothing, so the screen-off input gate does not apply.
        EnigoPointer(enigo_ungated()?).position()
    }

    /// True coordinate hit-test via `AXUIElementCopyElementAtPosition`.
    ///
    /// This used to return the frontmost *window's* metadata regardless of the
    /// point, which made it impossible to tell what kind of control the cursor
    /// was actually over — a code editor, a browser address bar, a read-only
    /// document. The old behaviour is kept as the fallback rather than
    /// erroring: a miss (over the desktop, or an app that refuses hit-testing)
    /// should not regress the Inspector's pick affordance to a failure.
    fn pick_at_point(&self, point: Point) -> Result<ElementInfo> {
        if !raw::is_trusted() {
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted".into(),
            });
        }
        let Some(element) = raw::element_at_position(point.x as f32, point.y as f32) else {
            let snap = read_focused_window()?;
            return Ok(focused_to_element_info(&snap));
        };
        let pid = raw::element_pid(&element);
        // The cached focused-window snapshot already knows the frontmost
        // process's name; borrow it when the hit landed in that same process
        // (the overwhelmingly common case) rather than paying for another look-up.
        let focused = read_focused_window().ok();
        let process_name = focused
            .as_ref()
            .filter(|snap| pid.is_some() && snap.pid == pid)
            .and_then(|snap| snap.process_name.as_deref());
        let mut info = ax_element_to_info(&element, pid, process_name);
        // A picked reference is written down and used later, so it is a recipe
        // rather than a handle.
        if let Some(pid) = pid {
            if let Some(loc) = locator::locator_for_element(&element, pid, process_name) {
                info.element_ref = ElementRef(loc.encode());
            }
        }
        Ok(info)
    }

    fn read_text_selection(&self) -> Result<Option<TextSelectionSnapshot>> {
        if !raw::is_trusted() {
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted".into(),
            });
        }
        let Some(pid) = raw::system_wide_focused_pid() else {
            return Ok(None);
        };
        // Every request shares one worker thread, so an application that does
        // not answer may hold it for one short timeout, not for the default of
        // six seconds per message. An element does not inherit the timeout of
        // its application; if the application is stuck, the first message says
        // so and nothing else is asked.
        let app = AxElement::application(pid);
        raw::set_messaging_timeout(&app, SELECTION_READ_TIMEOUT_SECONDS);
        raw::activate_web_a11y(&app);
        let Some(element) = raw::focused_ui_element(&app) else {
            return Ok(None);
        };
        raw::set_messaging_timeout(&element, SELECTION_READ_TIMEOUT_SECONDS);
        let process_name = app.title();
        let window = raw::resolve_window_root(&app);
        raw::set_messaging_timeout(&window, SELECTION_READ_TIMEOUT_SECONDS);
        let window_title = window.title();
        if super::shared::credential_window::selection_context_is_sensitive(
            process_name.as_deref(),
            window_title.as_deref(),
            element.subrole().as_deref() == Some("AXSecureTextField"),
        ) {
            return Err(AutomationError::PermissionDenied {
                reason: "focused window contains a credential control".into(),
            });
        }
        let source_url = raw::web_area_url(&element);
        let Some(text) = raw::selected_text(&element) else {
            return Ok(None);
        };
        let mut snapshot = build_text_selection(
            &text,
            process_name.as_deref().unwrap_or("Unknown"),
            window_title.as_deref(),
            raw::selected_text_bounds(&element),
        );
        if let Some(snapshot) = snapshot.as_mut() {
            snapshot.source_pid = Some(pid);
            snapshot.source_url = source_url;
        }
        Ok(snapshot)
    }

    /// Answered entirely through AX — no `osascript`.
    ///
    /// This runs on every gated pointer release, so the old
    /// `read_focused_window()` path (which shells out and caches for 250ms)
    /// would fork a process whenever the cache missed. `AXFocusedApplication`
    /// off the system-wide element is one mach round-trip and needs only the
    /// grant this backend already requires.
    fn selection_preflight(&self) -> Result<SelectionPreflight> {
        let trusted = raw::is_trusted();
        if !trusted {
            return Ok(SelectionPreflight {
                trusted: false,
                ..Default::default()
            });
        }
        let Some(pid) = raw::system_wide_focused_pid() else {
            return Ok(SelectionPreflight {
                trusted: true,
                ..Default::default()
            });
        };
        let app = AxElement::application(pid);
        raw::set_messaging_timeout(&app, PREFLIGHT_TIMEOUT_SECONDS);
        let focused = raw::focused_ui_element(&app);
        if let Some(focused) = &focused {
            raw::set_messaging_timeout(focused, PREFLIGHT_TIMEOUT_SECONDS);
        }
        let window = raw::resolve_window_root(&app);
        raw::set_messaging_timeout(&window, PREFLIGHT_TIMEOUT_SECONDS);
        let source_subrole = focused.as_ref().and_then(AxElement::subrole);
        let source_role = focused.as_ref().and_then(AxElement::role);
        let secure_field = source_subrole
            .as_deref()
            .is_some_and(|subrole| subrole == "AXSecureTextField");
        let editable = !secure_field
            && source_role
                .as_deref()
                .is_some_and(|role| matches!(role, "AXTextArea" | "AXTextField" | "AXComboBox"));
        Ok(SelectionPreflight {
            pid: Some(pid),
            process_name: app.title(),
            window_title: window.title(),
            // Rides the round-trip we are already making — the focused element
            // is in hand, so walking to its web area costs no extra hop. Never
            // read for a password field.
            source_url: focused
                .as_ref()
                .filter(|_| !secure_field)
                .and_then(raw::web_area_url),
            source_subrole,
            editable,
            secure_field,
            trusted: true,
        })
    }
}

/// The preflight sits on the pointer-release path, so a wedged app must cost
/// a fraction of a frame rather than the AX default of 6 seconds.
const PREFLIGHT_TIMEOUT_SECONDS: f32 = 0.25;
/// The read copies text, so it gets longer than the preflight.
const SELECTION_READ_TIMEOUT_SECONDS: f32 = 1.0;

/// How long a tree read waits for an application that was just started.
const WINDOW_STARTUP_WAIT: Duration = Duration::from_secs(1);

/// Untrusted, every attribute read of another process fails and a walk would
/// quietly find nothing, so ask for the grant instead.
fn require_trust() -> Result<()> {
    if raw::is_trusted() {
        return Ok(());
    }
    raw::prompt_trust();
    Err(AutomationError::PermissionDenied {
        reason: "macOS Accessibility permission not granted — enable Cognia in \
                 System Settings › Privacy & Security › Accessibility, then retry"
            .into(),
    })
}

/// What an AX error says about whether the control did anything.
fn semantic_error(code: i32) -> NativeDeliveryError {
    use objc2_application_services::AXError;
    let error = AutomationError::BackendError {
        message: format!("AX semantic action failed with AXError {code}"),
    };
    match AXError(code) {
        // The control has no such action, so the pointer may be used instead.
        AXError::ActionUnsupported | AXError::AttributeUnsupported => {
            AutomationError::UnsupportedPlatform.into()
        }
        AXError::InvalidUIElement => AutomationError::StaleElement.into(),
        // The request was turned down before it reached the control.
        AXError::IllegalArgument | AXError::APIDisabled => error.into(),
        _ => NativeDeliveryError::after_dispatch(error),
    }
}

fn has_focus(pid: u32, window: &AxElement, element: &AxElement) -> bool {
    let application = AxElement::application(pid);
    raw::set_messaging_timeout(&application, PREFLIGHT_TIMEOUT_SECONDS);
    raw::focused_window(&application).is_some_and(|focused| raw::same_element(window, &focused))
        && (raw::same_element(element, window)
            || raw::focused_ui_element(&application)
                .is_some_and(|focused| raw::same_element(element, &focused)))
}

fn wait_for_focus(
    pid: u32,
    window: &AxElement,
    element: &AxElement,
    allow_transition: impl Fn(Option<u32>) -> bool,
) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        crate::automation::execution::checkpoint()?;
        let foreground = raw::system_wide_focused_pid();
        if !allow_transition(foreground) {
            return Err(AutomationError::StaleElement);
        }
        if foreground == Some(pid) && has_focus(pid, window, element) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(AutomationError::PermissionDenied {
                reason: "explicit focus did not settle on the requested window/control".into(),
            });
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn safe_target(facts: HardTargetFacts<'_>) -> bool {
    facts
        .process_name
        .is_some_and(|name| !name.trim().is_empty() && name.len() <= 256)
        && facts.window_title.is_none_or(|title| title.len() <= 512)
        && !super::shared::credential_window::selection_context_is_sensitive(
            facts.process_name,
            facts.window_title,
            false,
        )
        && matches!(evaluate_hard_target(facts), Decision::Allow)
}

/// Bind the observed AX context to an OS process incarnation. Background
/// automation additionally requires explicit bundle enrollment before reads.
fn checked_window_facts(
    pid: u32,
    window: Option<&AxElement>,
    field: Option<&AxElement>,
    accept_bundle: impl FnOnce(&str) -> bool,
) -> Result<WindowFacts> {
    use crate::automation::agent_desktop::process_birth;
    if !raw::is_trusted() || pid == std::process::id() {
        return Err(denied());
    }
    let birth = process_birth(pid)?;
    let app = running_application_index()
        .remove(&pid)
        .ok_or(AutomationError::StaleElement)?;
    let bundle = app
        .bundle_id
        .filter(|s| !s.is_empty() && accept_bundle(s))
        .ok_or_else(denied)?;
    let title = window.and_then(AxElement::title);
    let url = field.and_then(raw::web_area_url);
    if !safe_target(HardTargetFacts {
        bundle_id: Some(&bundle),
        process_name: Some(&app.display_name),
        window_title: title.as_deref(),
        target_url: url.as_deref(),
    }) {
        return Err(denied());
    }
    if process_birth(pid)? != birth {
        return Err(AutomationError::StaleElement);
    }
    Ok(WindowFacts {
        bundle_id: bundle,
        process_name: app.display_name,
        window_title: title,
        window_number: None,
        target_url: url,
        process_id: pid,
        birth,
    })
}

fn write_once_at(
    expected: usize,
    current: Option<usize>,
    write: impl FnOnce() -> std::result::Result<(), i32>,
) -> Option<std::result::Result<(), i32>> {
    (current == Some(expected)).then(write)
}

fn insert_at_caret(
    element: &AxElement,
    expected: usize,
    value: &str,
    read_timeout: f32,
) -> Option<std::result::Result<(), i32>> {
    if element.selected_text_writable() != Ok(true) {
        return None;
    }
    write_once_at(expected, raw::insertion_point(element), || {
        // A document edit can take longer than a tree read. Losing this
        // synchronous write's reply must never cause a second insertion.
        raw::set_messaging_timeout(element, 1.5);
        let result = raw::set_string_value(element, "AXSelectedText", value);
        raw::set_messaging_timeout(element, read_timeout);
        result
    })
}

fn backend_error(error: impl std::fmt::Display) -> AutomationError {
    AutomationError::BackendError {
        message: error.to_string(),
    }
}

fn screen_off_point(point: Point) -> Result<Point> {
    crate::automation::virtual_display::driver_macos::validate_point(point).map_err(|e| {
        AutomationError::BackendError {
            message: e.to_string(),
        }
    })
}

fn screen_off_prepare(pid: u32) -> Result<()> {
    crate::automation::virtual_display::driver_macos::prepare_application(pid).map_err(|e| {
        AutomationError::BackendError {
            message: e.to_string(),
        }
    })
}

fn screen_off_element(element: &AxElement) -> Result<()> {
    if let Some(pid) = raw::element_pid(element) {
        screen_off_prepare(pid)?;
    }
    if crate::automation::virtual_display::driver_macos::target()
        .map_err(|e| AutomationError::BackendError {
            message: e.to_string(),
        })?
        .is_some()
    {
        let rect = raw::read_rect(element).ok_or(AutomationError::StaleElement)?;
        screen_off_point(Point {
            x: rect.x,
            y: rect.y,
        })?;
        screen_off_point(Point {
            x: rect.x.saturating_add(rect.width.saturating_sub(1)),
            y: rect.y.saturating_add(rect.height.saturating_sub(1)),
        })?;
    }
    Ok(())
}

fn screen_off_input_generation() -> Result<Option<u64>> {
    crate::automation::execution::checkpoint()?;
    crate::automation::virtual_display::driver_macos::input_generation().map_err(|e| {
        AutomationError::BackendError {
            message: e.to_string(),
        }
    })
}

fn screen_off_input_continues(generation: Option<u64>) -> Result<()> {
    crate::automation::execution::checkpoint()?;
    crate::automation::virtual_display::driver_macos::validate_input_generation(generation).map_err(
        |e| AutomationError::BackendError {
            message: e.to_string(),
        },
    )
}

fn screen_off_input_ready() -> Result<()> {
    crate::automation::execution::checkpoint()?;
    crate::automation::virtual_display::driver_macos::validate_input().map_err(|e| {
        AutomationError::BackendError {
            message: e.to_string(),
        }
    })
}

fn enigo_new() -> Result<Enigo> {
    screen_off_input_ready()?;
    enigo_ungated()
}

/// Only for reads, which must work whatever the screen-off state.
fn enigo_ungated() -> Result<Enigo> {
    Enigo::new(&Settings::default()).map_err(|e| AutomationError::BackendError {
        message: format!("enigo init failed: {e}"),
    })
}

struct EnigoPointer<M>(M);

impl<M: Mouse> PointerDevice for EnigoPointer<M> {
    fn position(&mut self) -> Result<Point> {
        let (x, y) = self.0.location().map_err(input_err("pointer position"))?;
        Ok(Point { x, y })
    }
    fn move_to(&mut self, point: Point) -> Result<()> {
        self.0
            .move_mouse(point.x, point.y, enigo::Coordinate::Abs)
            .map_err(input_err("pointer move"))
    }
    fn button(&mut self, button: MouseButton, transition: ButtonTransition) -> Result<()> {
        let button = match button {
            MouseButton::Left => enigo::Button::Left,
            MouseButton::Right => enigo::Button::Right,
            MouseButton::Middle => enigo::Button::Middle,
        };
        let direction = match transition {
            ButtonTransition::Down => Direction::Press,
            ButtonTransition::Up => Direction::Release,
        };
        self.0
            .button(button, direction)
            .map_err(input_err("pointer button"))
    }
    fn wheel(&mut self, delta: i32, horizontal: bool) -> Result<()> {
        let axis = if horizontal {
            enigo::Axis::Horizontal
        } else {
            enigo::Axis::Vertical
        };
        // Enigo counts notches, the wire counts wheel units.
        self.0
            .scroll(pointer::wheel_notches(delta), axis)
            .map_err(input_err("pointer wheel"))
    }
}

fn sleep(duration: Duration) {
    std::thread::sleep(duration);
}

fn input_err(label: &'static str) -> impl Fn(enigo::InputError) -> AutomationError {
    move |e| AutomationError::BackendError {
        message: format!("{label}: {e}"),
    }
}

fn modifier_to_enigo(m: Modifier) -> enigo::Key {
    match m {
        Modifier::Shift => enigo::Key::Shift,
        Modifier::Control => enigo::Key::Control,
        Modifier::Alt => enigo::Key::Alt,
        Modifier::Meta => enigo::Key::Meta,
    }
}

fn named_to_enigo(n: NamedKey) -> enigo::Key {
    match n {
        NamedKey::Enter => enigo::Key::Return,
        NamedKey::Tab => enigo::Key::Tab,
        NamedKey::Escape => enigo::Key::Escape,
        NamedKey::Backspace => enigo::Key::Backspace,
        NamedKey::Delete => enigo::Key::Delete,
        NamedKey::Space => enigo::Key::Space,
        NamedKey::Home => enigo::Key::Home,
        NamedKey::End => enigo::Key::End,
        NamedKey::PageUp => enigo::Key::PageUp,
        NamedKey::PageDown => enigo::Key::PageDown,
        NamedKey::ArrowUp => enigo::Key::UpArrow,
        NamedKey::ArrowDown => enigo::Key::DownArrow,
        NamedKey::ArrowLeft => enigo::Key::LeftArrow,
        NamedKey::ArrowRight => enigo::Key::RightArrow,
        NamedKey::F(n) => function_key_to_enigo(n),
    }
}

/// Map a function-key number (`F1`–`F24`, the range accepted by
/// `parse_function_key`) onto enigo's discrete `Key::F1`…`Key::F20` variants.
/// enigo 0.6 has no `Key::F(n)` tuple variant — each function key is its own
/// enum variant — and on macOS it only defines through `F20` (`F21`–`F24` are
/// gated to Windows / non-macOS unix). `F21`–`F24` therefore clamp to `F20`,
/// the highest function key the macOS backend can synthesize. The remaining
/// `_` arm is unreachable: `parse_function_key` rejects anything outside
/// `1..=24` before a `NamedKey::F` is ever constructed.
fn function_key_to_enigo(n: u8) -> enigo::Key {
    match n {
        1 => enigo::Key::F1,
        2 => enigo::Key::F2,
        3 => enigo::Key::F3,
        4 => enigo::Key::F4,
        5 => enigo::Key::F5,
        6 => enigo::Key::F6,
        7 => enigo::Key::F7,
        8 => enigo::Key::F8,
        9 => enigo::Key::F9,
        10 => enigo::Key::F10,
        11 => enigo::Key::F11,
        12 => enigo::Key::F12,
        13 => enigo::Key::F13,
        14 => enigo::Key::F14,
        15 => enigo::Key::F15,
        16 => enigo::Key::F16,
        17 => enigo::Key::F17,
        18 => enigo::Key::F18,
        19 => enigo::Key::F19,
        20..=24 => enigo::Key::F20,
        _ => enigo::Key::F1,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Focused-window metadata via `osascript`. Cached for 250ms.
// ─────────────────────────────────────────────────────────────────────────────

fn running_applications() -> Vec<ResolvedApplication> {
    running_applications_and_kind()
        .into_iter()
        .map(|(application, _)| application)
        .collect()
}

/// The running applications, and whether each is an ordinary one with a place
/// in the Dock rather than a helper.
fn running_applications_and_kind() -> Vec<(ResolvedApplication, bool)> {
    autoreleasepool(|_| {
        let workspace = NSWorkspace::sharedWorkspace();
        let mut applications = workspace
            .runningApplications()
            .iter()
            .filter_map(|application| {
                let process_id = application.processIdentifier();
                if process_id <= 0 {
                    return None;
                }
                let display_name = application.localizedName()?.to_string();
                let bundle_id = application
                    .bundleIdentifier()
                    .map(|identifier| identifier.to_string());
                let path = application
                    .bundleURL()
                    .and_then(|url| url.path())
                    .map(|path| path.to_string());
                let application_itself =
                    application.activationPolicy() == NSApplicationActivationPolicy::Regular;
                Some((
                    ResolvedApplication {
                        bundle_id,
                        path,
                        display_name,
                        process_id: process_id as u32,
                    },
                    application_itself,
                ))
            })
            .collect::<Vec<_>>();
        applications.sort_by(|(left, _), (right, _)| {
            left.display_name
                .to_ascii_lowercase()
                .cmp(&right.display_name.to_ascii_lowercase())
                .then(left.process_id.cmp(&right.process_id))
        });
        applications
    })
}

/// Running applications by pid, read once. The region picker labels every
/// window of a snapshot with its application and needs the lookup per window,
/// not one workspace enumeration per window.
pub(crate) fn running_application_index() -> std::collections::HashMap<u32, ResolvedApplication> {
    running_applications()
        .into_iter()
        .map(|application| (application.process_id, application))
        .collect()
}

/// The bundle id of one running application, without listing all of them.
pub(crate) fn bundle_id_of(process_id: u32) -> Option<String> {
    autoreleasepool(|_| {
        let process_id = i32::try_from(process_id).ok()?;
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(process_id)?;
        Some(app.bundleIdentifier()?.to_string())
    })
}

fn find_running_application(locator: &AppLocator) -> Result<Option<ResolvedApplication>> {
    only_application(locator, running_applications_and_kind())
}

/// A helper often has the name or the bundle id of its application, which is
/// the one that is meant.
fn only_application(
    locator: &AppLocator,
    running: Vec<(ResolvedApplication, bool)>,
) -> Result<Option<ResolvedApplication>> {
    let (applications, helpers): (Vec<_>, Vec<_>) = running
        .into_iter()
        .filter(|(application, _)| locator.names(application))
        .partition(|(_, application_itself)| *application_itself);
    let meant = if applications.is_empty() {
        helpers
    } else {
        applications
    };
    only_instance(
        meant
            .into_iter()
            .map(|(application, _)| application)
            .collect(),
    )
}

#[derive(Debug, Clone)]
struct FocusedSnapshot {
    process_name: Option<String>,
    window_title: Option<String>,
    pid: Option<u32>,
}

struct FocusedCache {
    snapshot: Option<FocusedSnapshot>,
    captured_at: Instant,
}

static FOCUSED_CACHE: Lazy<Mutex<FocusedCache>> = Lazy::new(|| {
    Mutex::new(FocusedCache {
        snapshot: None,
        captured_at: Instant::now() - Duration::from_secs(60),
    })
});

const FOCUS_CACHE_TTL: Duration = Duration::from_millis(250);

fn read_focused_window() -> Result<FocusedSnapshot> {
    {
        let guard = FOCUSED_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(snap) = guard.snapshot.as_ref() {
            if guard.captured_at.elapsed() < FOCUS_CACHE_TTL {
                return Ok(snap.clone());
            }
        }
    }
    let snap = fork_osascript()?;
    let mut guard = FOCUSED_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    guard.snapshot = Some(snap.clone());
    guard.captured_at = Instant::now();
    Ok(snap)
}

/// Whether this process holds the macOS Accessibility grant.
///
/// Narrow re-export of `raw::is_trusted` so the recorder's preflight can report
/// the grant without opening the whole `raw` FFI module up.
pub fn accessibility_trusted() -> bool {
    raw::is_trusted()
}

pub(crate) fn focused_window_credential_signals() -> Option<(Option<String>, Option<String>, bool)>
{
    if !raw::is_trusted() {
        return None;
    }
    let snap = read_focused_window().ok()?;
    let secure_text_field = snap
        .pid
        .map(|pid| raw::focused_element_is_secure_text_field(&AxElement::application(pid)))
        .unwrap_or(false);
    Some((snap.process_name, snap.window_title, secure_text_field))
}

fn fork_osascript() -> Result<FocusedSnapshot> {
    // Single AppleScript run that returns three lines:
    //   line 1: front process name
    //   line 2: front process PID
    //   line 3: front window name (or empty)
    let script = r#"tell application "System Events"
    set frontApp to first process whose frontmost is true
    set procName to name of frontApp
    set procPid to unix id of frontApp
    set winName to ""
    try
        set winName to name of front window of frontApp
    end try
end tell
return procName & "\n" & procPid & "\n" & winName"#;
    let output = std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| AutomationError::BackendError {
            message: format!("osascript spawn failed: {e}"),
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Err(AutomationError::BackendError {
            message: format!("osascript exited {}: {stderr}", output.status),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut lines = stdout.lines();
    let process_name = lines
        .next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let pid = lines.next().and_then(|s| s.trim().parse::<u32>().ok());
    let window_title = lines
        .next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(FocusedSnapshot {
        process_name,
        window_title,
        pid,
    })
}

/// Ref for the focused window.
///
/// Prefers a re-resolvable locator rooted at the window; falls back to the
/// legacy observability string only when there is no pid to root it at (the
/// focused-window probe failed), where any ref would be unresolvable anyway.
fn focused_element_ref(snap: &FocusedSnapshot) -> ElementRef {
    match snap.pid {
        Some(pid) => {
            ElementRef(locator::locator_for_window_root(pid, snap.process_name.as_deref()).encode())
        }
        None => snap_to_element_ref(snap),
    }
}

fn snap_to_element_ref(snap: &FocusedSnapshot) -> ElementRef {
    // Opaque ref convention on macOS: "macos|pid=<n>|title=<title>".
    // The renderer never inspects the inner string — it just passes it
    // back to subsequent calls — so we use a printable shape that's
    // helpful when debugging audit rows.
    let pid_part = snap.pid.map(|p| p.to_string()).unwrap_or_default();
    let title_part = snap.window_title.clone().unwrap_or_default();
    ElementRef(format!("macos|pid={pid_part}|title={title_part}"))
}

/// Convert a live AX element into our `ElementInfo`:
///
///   - `control_type` ← `AXRole`, `class_name` ← `AXSubrole`, `automation_id` ←
///     `AXIdentifier`.
///   - `name` ← first non-empty of `AXTitle` → `AXDescription` → string
///     `AXValue` → `AXRoleDescription` (most controls have no `AXTitle`).
///   - `is_enabled` / `is_focused` ← `AXEnabled` / `AXFocused`.
///   - `bounding_rect` ← `AXPosition` + `AXSize` (global screen coordinates).
///
/// All reads are best-effort; absent attributes fall back to sane defaults. The
/// ref is an observability string, not a re-resolvable handle.
/// A poisoned lock here means another thread panicked while holding backend
/// state. Report it rather than propagating the panic — the worker rebuilds
/// the backend on the next request.
fn poisoned<T>(error: std::sync::PoisonError<T>) -> AutomationError {
    AutomationError::BackendError {
        message: format!("ax backend lock poisoned: {error}"),
    }
}

fn ax_element_to_info(el: &AxElement, pid: Option<u32>, proc_name: Option<&str>) -> ElementInfo {
    let role = el.role();
    let subrole = el.subrole();
    let secure_field = subrole.as_deref() == Some("AXSecureTextField");
    let title = (!secure_field).then(|| el.title()).flatten();
    let description = (!secure_field).then(|| el.description()).flatten();
    let role_description = (!secure_field).then(|| el.role_description()).flatten();
    let identifier = el.identifier();
    let name = project_ax_name(
        secure_field,
        title.clone(),
        description,
        (!secure_field)
            .then(|| raw::read_value_string(el))
            .flatten(),
        role_description,
    );
    let element_ref = ElementRef(format!(
        "macos|role={}|title={}",
        role.as_deref().unwrap_or(""),
        name.as_deref().unwrap_or("")
    ));
    ElementInfo {
        element_ref,
        name,
        automation_id: identifier,
        control_type: role,
        class_name: subrole,
        bounding_rect: raw::read_rect(el),
        is_enabled: raw::read_bool(el, "AXEnabled").unwrap_or(true),
        is_focused: raw::read_bool(el, "AXFocused").unwrap_or(false),
        process_id: pid,
        process_name: proc_name.map(|s| s.to_string()),
        window_title: title,
        children: None,
    }
}

/// First non-empty AX name candidate, in priority order:
/// `AXTitle` → `AXDescription` → string `AXValue` → `AXRoleDescription`.
/// Pure so it's unit-tested on every host (including the Windows dev box where
/// this module doesn't compile — the logic still needs coverage).
fn pick_name(
    title: Option<String>,
    description: Option<String>,
    value: Option<String>,
    role_description: Option<String>,
) -> Option<String> {
    title.or(description).or(value).or(role_description)
}

fn project_ax_name(
    secure_field: bool,
    title: Option<String>,
    description: Option<String>,
    value: Option<String>,
    role_description: Option<String>,
) -> Option<String> {
    secure_field
        .then(|| "[REDACTED]".into())
        .or_else(|| pick_name(title, description, value, role_description))
}

fn focused_to_element_info(snap: &FocusedSnapshot) -> ElementInfo {
    ElementInfo {
        element_ref: focused_element_ref(snap),
        name: snap.window_title.clone(),
        automation_id: None,
        control_type: None,
        class_name: None,
        bounding_rect: None,
        is_enabled: true,
        is_focused: true,
        process_id: snap.pid,
        process_name: snap.process_name.clone(),
        window_title: snap.window_title.clone(),
        children: None,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn insertion_checks_process_bundle_window_and_web_target() {
        use crate::automation::policy::HardTargetFacts;

        let editor = HardTargetFacts {
            process_name: Some("TextEdit"),
            bundle_id: Some("com.apple.TextEdit"),
            window_title: Some("Draft"),
            target_url: None,
        };
        assert!(super::safe_target(editor));
        for blocked in [
            HardTargetFacts {
                process_name: Some("Terminal"),
                ..editor
            },
            HardTargetFacts {
                process_name: Some("1Password"),
                ..editor
            },
            HardTargetFacts {
                bundle_id: Some("com.cognia.desktop"),
                ..editor
            },
            HardTargetFacts {
                bundle_id: Some("com.apple.systempreferences"),
                ..editor
            },
            HardTargetFacts {
                window_title: Some("Password"),
                ..editor
            },
            HardTargetFacts {
                window_title: Some("Your connection is not private"),
                ..editor
            },
            HardTargetFacts {
                target_url: Some("chrome://settings/security"),
                ..editor
            },
        ] {
            assert!(!super::safe_target(blocked), "{blocked:?}");
        }
    }

    #[test]
    fn caret_recheck_rejects_a_move_or_selection_and_never_replays_an_uncertain_write() {
        for position in [None, Some(2)] {
            assert_eq!(
                super::write_once_at(1, position, || panic!("changed caret")),
                None,
            );
        }
        let mut writes = 0;
        assert_eq!(
            super::write_once_at(1, Some(1), || {
                writes += 1;
                Err(-1)
            }),
            Some(Err(-1)),
        );
        assert_eq!(writes, 1);
    }

    #[test]
    fn unsupported_ax_filters_are_rejected_before_resolving_a_scope() {
        use super::*;
        let backend = AxBackend::default();
        for kinds in [
            vec![EventKind::StructureChanged],
            vec![EventKind::PropertyChanged],
            vec![EventKind::PropertyChanged, EventKind::StructureChanged],
        ] {
            let result = backend.subscribe_events(EventFilter {
                kinds: Some(kinds),
                scope: Some(ElementRef("unknown".into())),
            });
            assert!(
                matches!(result, Err(AutomationError::UnsupportedPlatform)),
                "{result:?}"
            );
            assert!(backend.events.lock().unwrap().is_none());
        }
    }

    #[test]
    fn an_application_is_told_from_its_helpers_and_not_from_its_second_instance() {
        let notes = |process_id, application_itself| {
            (
                ResolvedApplication {
                    bundle_id: Some("com.example.notes".into()),
                    path: None,
                    display_name: "Notes".into(),
                    process_id,
                },
                application_itself,
            )
        };
        let asked = AppLocator::BundleId {
            bundle_id: "com.example.Notes".into(),
        };
        let found = |running| {
            only_application(&asked, running).map(|found| found.map(|app| app.process_id))
        };
        assert_eq!(found(vec![]).unwrap(), None);
        assert_eq!(found(vec![notes(7, false)]).unwrap(), Some(7));
        assert_eq!(
            found(vec![notes(7, false), notes(8, true), notes(9, false)]).unwrap(),
            Some(8)
        );
        let several = found(vec![notes(8, true), notes(9, true)]).unwrap_err();
        assert!(several.to_string().contains("processId 8"));
        assert!(several.to_string().contains("processId 9"));
        assert!(found(vec![notes(7, false), notes(9, false)]).is_err());
    }

    #[test]
    fn what_open_says_about_a_refusal_is_passed_on() {
        let ran = |script: &str| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            let mut opening = Opening::run(command).unwrap();
            let deadline = Instant::now() + Duration::from_secs(20);
            while opening.is_running() {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            opening.refusal()
        };
        assert_eq!(ran("exit 0"), None);
        assert_eq!(
            ran("echo 'Unable to find it' >&2; exit 1").as_deref(),
            Some("Unable to find it")
        );
    }

    #[test]
    fn the_pointer_adapter_turns_wheel_units_into_notches() {
        use super::*;
        #[derive(Default)]
        struct Recorder(Vec<(i32, enigo::Axis)>);
        impl Mouse for Recorder {
            fn button(&mut self, _: enigo::Button, _: Direction) -> enigo::InputResult<()> {
                unreachable!()
            }
            fn move_mouse(
                &mut self,
                _: i32,
                _: i32,
                _: enigo::Coordinate,
            ) -> enigo::InputResult<()> {
                unreachable!()
            }
            fn scroll(&mut self, length: i32, axis: enigo::Axis) -> enigo::InputResult<()> {
                self.0.push((length, axis));
                Ok(())
            }
            fn main_display(&self) -> enigo::InputResult<(i32, i32)> {
                unreachable!()
            }
            fn location(&self) -> enigo::InputResult<(i32, i32)> {
                Ok((3, 4))
            }
        }
        let mut pointer = EnigoPointer(Recorder::default());
        for (delta, horizontal) in [(120, false), (1, false), (-240, true)] {
            pointer.wheel(delta, horizontal).unwrap();
        }
        assert_eq!(
            pointer.0 .0,
            vec![
                (1, enigo::Axis::Vertical),
                (1, enigo::Axis::Vertical),
                (-2, enigo::Axis::Horizontal)
            ]
        );
        assert_eq!(pointer.position().unwrap(), Point { x: 3, y: 4 });
    }

    #[test]
    fn only_an_action_the_control_may_have_seen_counts_as_sent() {
        use super::*;
        use objc2_application_services::AXError;
        for (code, sent, fallback) in [
            (AXError::ActionUnsupported, false, true),
            (AXError::AttributeUnsupported, false, true),
            (AXError::InvalidUIElement, false, false),
            (AXError::IllegalArgument, false, false),
            (AXError::CannotComplete, true, false),
            (AXError::Failure, true, false),
        ] {
            let outcome = semantic_error(code.0);
            assert_eq!(outcome.may_have_delivered, sent, "{code:?}");
            assert_eq!(
                matches!(outcome.error, AutomationError::UnsupportedPlatform),
                fallback,
                "{code:?}"
            );
        }
    }

    #[test]
    fn a_reference_of_a_tree_that_is_gone_is_never_replayed() {
        let backend = AxBackend::default();
        let forgotten = AxBackend::default().elements.lock().unwrap().mint();
        assert!(matches!(
            backend.resolve_element(&ElementRef(forgotten)),
            Err(AutomationError::StaleElement)
        ));
    }

    #[test]
    fn a_recipe_for_a_process_that_is_gone_is_stale() {
        let backend = AxBackend::default();
        let locator = element_locator::ElementLocator::new(
            element_locator::LocatorBackend::Macos,
            element_locator::AppIdentity {
                pid: 999_999,
                bundle_id: None,
                process_name: None,
            },
        );
        assert!(matches!(
            backend.resolve_element(&ElementRef(locator.encode())),
            Err(AutomationError::StaleElement)
        ));
    }
    #[test]
    fn virtual_display_global_coordinate_contract() {
        let _target = crate::automation::virtual_display::driver_macos::TARGET_TEST_LOCK.lock();
        let point = crate::automation::types::Point { x: 500, y: 300 };
        let mapped = super::screen_off_point(point).unwrap();
        assert_eq!((mapped.x, mapped.y), (500, 300));
    }
    use super::*;

    #[test]
    fn focused_to_element_info_passes_metadata_through() {
        let snap = FocusedSnapshot {
            process_name: Some("Safari".into()),
            window_title: Some("Apple - Start".into()),
            pid: Some(1234),
        };
        let info = focused_to_element_info(&snap);
        assert_eq!(info.process_name.as_deref(), Some("Safari"));
        assert_eq!(info.process_id, Some(1234));
        assert_eq!(info.window_title.as_deref(), Some("Apple - Start"));
        assert!(info.is_focused);
    }

    #[test]
    fn focused_element_ref_is_a_replayable_locator_when_a_pid_is_known() {
        let snap = FocusedSnapshot {
            process_name: Some("Example".into()),
            window_title: Some("Untitled".into()),
            pid: Some(4242),
        };
        let r = focused_element_ref(&snap);
        let decoded = element_locator::ElementLocator::decode(&r.0)
            .expect("focus ref must be a decodable locator, not an observability string");
        assert_eq!(decoded.app.pid, 4242);
        assert_eq!(decoded.app.process_name.as_deref(), Some("Example"));
        // Rooted at the window: an empty path IS the window root.
        assert!(decoded.path.is_empty());
    }

    #[test]
    fn focused_element_ref_falls_back_to_the_legacy_marker_without_a_pid() {
        // No pid means no application to root a recipe at — any locator would
        // be unresolvable, so the observability string is the honest answer.
        let snap = FocusedSnapshot {
            process_name: None,
            window_title: Some("Untitled".into()),
            pid: None,
        };
        let r = focused_element_ref(&snap);
        assert!(r.0.starts_with("macos|"));
        assert!(element_locator::ElementLocator::decode(&r.0).is_none());
    }

    #[test]
    fn a_legacy_ref_from_a_previous_build_is_refused_not_guessed_at() {
        let backend = AxBackend::default();
        let err = backend
            .resolve_element(&ElementRef("macos|pid=42|element=7f00".into()))
            .expect_err("legacy refs must not resolve");
        assert!(matches!(err, AutomationError::StaleElement));
    }

    #[test]
    fn an_uncached_locator_for_a_dead_pid_reports_stale() {
        let backend = AxBackend::default();
        let mut loc = element_locator::ElementLocator::new(
            element_locator::LocatorBackend::Macos,
            element_locator::AppIdentity {
                // A pid that owns no accessible windows.
                pid: 999_999,
                bundle_id: None,
                process_name: None,
            },
        );
        loc.path = vec![element_locator::AncestryStep {
            role: Some("AXButton".into()),
            ..Default::default()
        }];
        let err = backend
            .resolve_element(&ElementRef(loc.encode()))
            .expect_err("a recipe that matches nothing must be stale");
        assert!(matches!(err, AutomationError::StaleElement));
    }

    #[test]
    fn snap_to_element_ref_uses_macos_marker_for_observability() {
        let snap = FocusedSnapshot {
            process_name: None,
            window_title: Some("Untitled".into()),
            pid: Some(42),
        };
        let r = snap_to_element_ref(&snap);
        assert!(r.0.starts_with("macos|"));
        assert!(r.0.contains("pid=42"));
    }

    #[test]
    fn secure_field_projection_never_exposes_name_candidates() {
        assert_eq!(
            project_ax_name(
                true,
                Some("title-secret".into()),
                Some("description-secret".into()),
                Some("value-secret".into()),
                Some("role-secret".into()),
            )
            .as_deref(),
            Some("[REDACTED]")
        );
    }

    #[test]
    fn function_keys_map_to_discrete_enigo_variants() {
        assert_eq!(function_key_to_enigo(1), enigo::Key::F1);
        assert_eq!(function_key_to_enigo(12), enigo::Key::F12);
        assert_eq!(function_key_to_enigo(19), enigo::Key::F19);
        // macOS enigo caps at F20; F20–F24 all clamp to F20.
        assert_eq!(function_key_to_enigo(20), enigo::Key::F20);
        assert_eq!(function_key_to_enigo(24), enigo::Key::F20);
        // Out-of-range is unreachable via the parser but must stay total.
        assert_eq!(function_key_to_enigo(0), enigo::Key::F1);
        assert_eq!(function_key_to_enigo(99), enigo::Key::F1);
    }

    #[test]
    fn named_f_key_routes_through_function_key_map() {
        assert_eq!(named_to_enigo(NamedKey::F(5)), enigo::Key::F5);
    }

    /// End-to-end over the real AX server: tree read, locator replay,
    /// hit-test, selection preflight and the observer thread, against a live
    /// application. Needs this process to hold the Accessibility grant — run
    /// it from a terminal that has it:
    /// `COGNIA_AX_TEST_PID=$(pgrep -x Finder) cargo test -p cognia-automation
    /// --lib reads_and_replays_a_live_application -- --ignored`.
    #[test]
    #[ignore = "requires a macOS process with the Accessibility grant and a live target app"]
    fn reads_and_replays_a_live_application() {
        let pid: u32 = std::env::var("COGNIA_AX_TEST_PID")
            .expect("set COGNIA_AX_TEST_PID to an application with a window")
            .parse()
            .expect("COGNIA_AX_TEST_PID must be a u32");
        assert!(
            raw::is_trusted(),
            "this process lacks the Accessibility grant"
        );
        let backend = AxBackend::new().unwrap();
        let application = ResolvedApplication {
            bundle_id: None,
            path: None,
            display_name: "AX fixture".into(),
            process_id: pid,
        };

        let tree = backend
            .read_application_tree(&application, None, TreeOpts::default())
            .unwrap();
        let root = tree.roots.first().expect("one window root");
        assert!(root.control_type.is_some(), "the root has an AXRole");
        assert_eq!(root.process_id, Some(pid));

        let child = root
            .children
            .as_ref()
            .and_then(|children| children.first())
            .expect("the window root has children");
        let replayed = backend.resolve_element(&child.element_ref).unwrap();
        assert_eq!(raw::element_pid(&replayed), Some(pid));
        assert_eq!(replayed.role(), child.control_type);
        // What a pick hands out must still name the control in another process.
        let recipe = locator::locator_for_element(&replayed, pid, None)
            .expect("a control in a window has a recipe");
        // It may refuse a control with a twin, but never name another one.
        assert!(locator::resolve_locator(&recipe)
            .map_or(true, |again| raw::same_element(&again, &replayed)));
        if let Some(rect) = &child.bounding_rect {
            let center_x = (rect.x + rect.width / 2) as f32;
            let center_y = (rect.y + rect.height / 2) as f32;
            assert!(raw::element_at_position(center_x, center_y).is_some());
        }

        let preflight = backend.selection_preflight().unwrap();
        assert!(preflight.trusted);

        let subscription = backend
            .subscribe_events(EventFilter {
                kinds: None,
                scope: None,
            })
            .unwrap();
        std::thread::sleep(Duration::from_millis(500));
        backend.unsubscribe(subscription).unwrap();
        assert!(
            backend.events.lock().unwrap().is_none(),
            "the observer thread stopped"
        );
    }

    #[test]
    fn pick_name_prefers_title_then_falls_back_in_order() {
        // Title wins when present.
        assert_eq!(
            pick_name(
                Some("Save".into()),
                Some("desc".into()),
                Some("val".into()),
                Some("button".into())
            )
            .as_deref(),
            Some("Save")
        );
        // Then description (most controls have no AXTitle).
        assert_eq!(
            pick_name(None, Some("Close window".into()), Some("val".into()), None).as_deref(),
            Some("Close window")
        );
        // Then a string AXValue (text fields).
        assert_eq!(
            pick_name(
                None,
                None,
                Some("hello@example.com".into()),
                Some("text field".into())
            )
            .as_deref(),
            Some("hello@example.com")
        );
        // Then the human-readable role description.
        assert_eq!(
            pick_name(None, None, None, Some("close button".into())).as_deref(),
            Some("close button")
        );
        // Nothing at all → unnamed.
        assert_eq!(pick_name(None, None, None, None), None);
    }
}

#[cfg(test)]
mod background_probe;
