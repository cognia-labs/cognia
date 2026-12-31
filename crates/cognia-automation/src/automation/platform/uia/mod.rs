//! Windows UI Automation back-end. Wraps `leexgone/uiautomation-rs` 0.25.
//!
//! The `UiaBackend` is constructed once on the worker thread (so COM is
//! initialized once in MTA). Every method is sync and assumes it's called
//! from that thread — the trait being `Send + !Sync` is enforced naturally
//! because `UIAutomation` is `Send` but not `Sync`.

use uiautomation::types::TreeScope;
use uiautomation::UIAutomation;

use parking_lot::Mutex;

use crate::automation::backend::{
    validate_live_element, validate_live_surface, ActionTargetContext, ApplicationScreenshot,
    AutomationBackend, FrontWindow, NativeDelivery, SelectionPreflight, SemanticAction,
    TargetActionKind, WindowHint,
};
use crate::automation::platform::shared::element_locator::ElementLocator;
use crate::automation::platform::shared::pointer;
use crate::automation::platform::shared::retained::{LastMatch, RetainedElements};
use crate::automation::platform::shared::tree_shape::{self, ChildPage, CollectedTree, TreeBudget};
use crate::automation::session::{AppLocator, ResolvedApplication, UiAction};
use crate::automation::types::*;
use crate::automation::virtual_display::driver_windows;

mod element;
mod events;
mod input;
pub(crate) mod locator;
mod pattern;
mod text_selection;

use crate::automation::platform::shared::screenshot;
use crate::automation::selection::{build_text_selection, TextSelectionSnapshot};
use element::describe;

pub struct UiaBackend {
    automation: UIAutomation,
    elements: Mutex<RetainedElements<uiautomation::UIElement>>,
    /// The window handle an id was last checked for.
    checked_window: Mutex<LastMatch<u32, xcap::Window>>,
    events: events::EventSubscriptions,
}

impl UiaBackend {
    fn retain(&self, element: uiautomation::UIElement) -> ElementRef {
        ElementRef(self.elements.lock().insert_loose(element))
    }

    /// The element a reference was handed out for, or the one its locator
    /// recipe still describes. The recipe is what a reference that was written
    /// down has left after a restart.
    fn resolve_element(&self, reference: &ElementRef) -> Result<uiautomation::UIElement> {
        if let Some(element) = self.elements.lock().get(&reference.0) {
            return Ok(element);
        }
        let recipe = ElementLocator::decode(&reference.0)
            .and_then(|recipe| locator::in_current_process(&self.automation, recipe))
            .ok_or(AutomationError::StaleElement)?;
        locator::resolve_locator(&self.automation, &recipe)
    }

    /// The window `id` of this application. Its handle answers for itself, so
    /// the steps of one action do not list every window each.
    fn checked_window(&self, app: &ResolvedApplication, id: u32) -> Result<xcap::Window> {
        self.checked_window.lock().get_or_find(
            |known, window| {
                *known == id
                    && window.pid().ok() == Some(app.process_id)
                    && window.is_minimized().ok() == Some(false)
            },
            || Ok((id, self.application_window(app, Some(id))?)),
        )
    }

    fn window_root(&self, id: u32) -> Result<uiautomation::UIElement> {
        self.automation
            .element_from_handle(native_window(id).into())
            .map_err(native_error)
    }

    fn read_window_tree(
        &self,
        root: &uiautomation::UIElement,
        app: &ResolvedApplication,
        title: Option<String>,
        budget: TreeBudget,
    ) -> Result<CollectedTree> {
        let condition = self
            .automation
            .create_true_condition()
            .map_err(native_error)?;
        let read = std::cell::RefCell::new(Vec::new());
        let tree = tree_shape::walk_tree(
            root,
            budget,
            &|element| {
                let mut info = describe(element);
                let reference = self.elements.lock().mint();
                info.element_ref = ElementRef(reference.clone());
                info.process_name = Some(app.display_name.clone());
                info.window_title = title.clone();
                read.borrow_mut().push((reference, element.clone()));
                info
            },
            &|element, limit| match element.find_all(TreeScope::Children, &condition) {
                Ok(children) => ChildPage::first(children, limit),
                // Success without an array is how some providers say "none".
                Err(error) if error.result().is_none() => ChildPage::first(Vec::new(), limit),
                Err(_) => ChildPage::failed(),
            },
        );
        self.elements.lock().insert_snapshot(read.into_inner());
        Ok(tree)
    }

    fn is_descendant(
        &self,
        element: &uiautomation::UIElement,
        ancestor: &uiautomation::UIElement,
    ) -> Result<bool> {
        let walker = self
            .automation
            .get_control_view_walker()
            .map_err(native_error)?;
        let mut current = element.clone();
        for _ in 0..64 {
            if self
                .automation
                .compare_elements(&current, ancestor)
                .map_err(native_error)?
            {
                return Ok(true);
            }
            let Ok(parent) = walker.get_parent(&current) else {
                break;
            };
            current = parent;
        }
        Ok(false)
    }

    fn target_document_url(&self, element: &uiautomation::UIElement) -> Option<String> {
        let walker = self.automation.get_control_view_walker().ok()?;
        let mut current = element.clone();
        for _ in 0..64 {
            if current
                .get_control_type()
                .ok()
                .is_some_and(|kind| format!("{kind:?}") == "Document")
            {
                if let Some(value) = current
                    .get_pattern::<uiautomation::patterns::UIValuePattern>()
                    .ok()
                    .and_then(|pattern| pattern.get_value().ok())
                {
                    if url::Url::parse(&value).is_ok() {
                        return Some(value);
                    }
                }
            }
            current = walker.get_parent(&current).ok()?;
        }
        None
    }
    fn application_window(
        &self,
        app: &ResolvedApplication,
        hint: Option<u32>,
    ) -> Result<xcap::Window> {
        let windows = xcap::Window::all().map_err(native_error)?;
        let candidates: Vec<_> = windows
            .iter()
            .filter_map(|window| {
                Some(crate::automation::backend::ApplicationWindow {
                    id: window.id().ok()?,
                    process_id: window.pid().ok()?,
                    focused: window.is_focused().unwrap_or(false),
                    minimized: window.is_minimized().unwrap_or(true),
                })
            })
            .collect();
        let selected = crate::automation::backend::select_application_window(
            &candidates,
            app.process_id,
            hint,
        )?;
        windows
            .into_iter()
            .find(|window| window.id().ok() == Some(selected))
            .ok_or(AutomationError::StaleElement)
    }

    pub fn new() -> std::result::Result<Self, String> {
        let automation =
            UIAutomation::new().map_err(|e| format!("UIAutomation::new failed: {e}"))?;
        Ok(Self {
            automation,
            elements: Mutex::default(),
            checked_window: Mutex::default(),
            events: events::EventSubscriptions::new()
                .map_err(|err| format!("UIA event subsystem failed: {err}"))?,
        })
    }
}

fn process_path(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buffer = vec![0_u16; 32_768];
    let mut len = buffer.len() as u32;
    let result = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut len,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    result.ok()?;
    String::from_utf16(&buffer[..len as usize]).ok()
}

pub(crate) fn process_name(pid: u32) -> Option<String> {
    let path = process_path(pid)?;
    std::path::Path::new(&path)
        .file_stem()
        .and_then(|value| value.to_str())
        .map(str::to_string)
}

fn native_window(id: u32) -> windows::Win32::Foundation::HWND {
    windows::Win32::Foundation::HWND(id as usize as *mut std::ffi::c_void)
}

fn native_error(error: impl std::fmt::Display) -> AutomationError {
    AutomationError::BackendError {
        message: error.to_string(),
    }
}

fn web_document_url(control_type: Option<&str>, value: &str) -> Option<String> {
    if control_type != Some("Document") {
        return None;
    }
    let parsed = url::Url::parse(value).ok()?;
    matches!(parsed.scheme(), "http" | "https").then(|| parsed.to_string())
}

impl UiaBackend {
    fn selection_window_and_url(
        &self,
        focused: &uiautomation::UIElement,
        read_url: bool,
    ) -> (Option<String>, Option<String>) {
        use uiautomation::patterns::UIValuePattern;
        let walker = self.automation.get_control_view_walker().ok();
        let mut ancestor = focused.clone();
        let mut window_title = None;
        let mut source_url = None;
        for _ in 0..=8 {
            let control_type = ancestor
                .get_control_type()
                .ok()
                .map(|value| format!("{value:?}"));
            if window_title.is_none() && control_type.as_deref() == Some("Window") {
                window_title = ancestor.get_name().ok().filter(|value| !value.is_empty());
            }
            if read_url && source_url.is_none() && control_type.as_deref() == Some("Document") {
                source_url = ancestor
                    .get_pattern::<UIValuePattern>()
                    .ok()
                    .and_then(|pattern| pattern.get_value().ok())
                    .and_then(|value| web_document_url(control_type.as_deref(), &value));
            }
            let Some(parent) = walker
                .as_ref()
                .and_then(|walker| walker.get_parent(&ancestor).ok())
            else {
                break;
            };
            ancestor = parent;
        }
        (window_title, source_url)
    }
}

impl AutomationBackend for UiaBackend {
    fn semantic_scroll(&self, element: &ElementRef, opts: ScrollOpts) -> NativeDelivery {
        pattern::scroll(&self.resolve_element(element)?, opts)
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
        pattern::click(&self.resolve_element(element)?)
    }

    fn semantic_action(&self, element: &ElementRef, action: &SemanticAction<'_>) -> NativeDelivery {
        pattern::perform(&self.resolve_element(element)?, action)
    }

    fn deliver_synthetic(
        &self,
        target: &ActionTargetContext<'_>,
        action: &UiAction,
    ) -> NativeDelivery {
        let guard_keyboard = || self.validate_action_target(target, TargetActionKind::Keyboard);
        let guard_pointer = |point: Point, held: bool| {
            self.validate_action_target(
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
        let device = input::SystemPointer;
        let sleep = std::thread::sleep;
        match action {
            UiAction::TypeText { text } => input::type_text(text, guard_keyboard),
            UiAction::PressKey { chord } => input::press_chord(chord, guard_keyboard),
            UiAction::Click { button, count } => {
                pointer::click(device, at()?, *button, *count, guard_pointer, sleep)
            }
            UiAction::Scroll { opts } => {
                pointer::scroll(device, at()?, *opts, guard_pointer, sleep)
            }
            UiAction::Drag { to, opts } => {
                pointer::drag(device, at()?, *to, opts, guard_pointer, sleep)
            }
            _ => Err(AutomationError::UnsupportedPlatform.into()),
        }
    }

    fn input_focus(&self, app: &ResolvedApplication) -> Result<Option<ElementRef>> {
        let element = self
            .automation
            .get_focused_element()
            .map_err(native_error)?;
        Ok((element.get_process_id().ok() == Some(app.process_id)).then(|| self.retain(element)))
    }

    fn validate_action_target(
        &self,
        target: &ActionTargetContext<'_>,
        kind: TargetActionKind,
    ) -> Result<()> {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, WindowFromPoint, GA_ROOT,
        };
        let id = u32::try_from(
            target
                .surface
                .window_id
                .ok_or(AutomationError::StaleElement)?,
        )
        .map_err(native_error)?;
        let window = self.checked_window(target.app, id)?;
        let hwnd = native_window(id);
        driver_windows::check_window(hwnd)?;
        let root = self.window_root(id)?;
        let observed = self.resolve_element(&target.root.element_ref)?;
        if !self
            .automation
            .compare_elements(&root, &observed)
            .map_err(native_error)?
        {
            return Err(AutomationError::StaleElement);
        }
        if let Some(expected) = target.element {
            let element = self.resolve_element(&expected.element_ref)?;
            let live = describe(&element);
            validate_live_element(expected, &live, kind)?;
            if !self.is_descendant(&element, &root)?
                || (kind == TargetActionKind::Pointer
                    && expected.bounding_rect != live.bounding_rect)
            {
                return Err(AutomationError::StaleElement);
            }
        }
        if matches!(kind, TargetActionKind::Pointer | TargetActionKind::Keyboard) {
            let surface = crate::automation::session::UiSurface {
                logical_bounds: Rect {
                    x: window.x().map_err(native_error)?,
                    y: window.y().map_err(native_error)?,
                    width: i32::try_from(window.width().map_err(native_error)?)
                        .map_err(native_error)?,
                    height: i32::try_from(window.height().map_err(native_error)?)
                        .map_err(native_error)?,
                },
                display_id: Some(
                    window
                        .current_monitor()
                        .map_err(native_error)?
                        .id()
                        .map_err(native_error)?
                        .to_string(),
                ),
                scale_factor: 1.0,
                ..target.surface.clone()
            };
            validate_live_surface(target.surface, &surface)?;
            if unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) } != hwnd {
                return Err(AutomationError::PermissionDenied {
                    reason: "synthetic input requires the observed window to remain foreground"
                        .into(),
                });
            }
        }
        if kind == TargetActionKind::Keyboard {
            let expected = target
                .element
                .map(|e| &e.element_ref)
                .or(target.input_focus)
                .ok_or(AutomationError::StaleElement)?;
            let element = self.resolve_element(expected)?;
            let focused = self
                .automation
                .get_focused_element()
                .map_err(native_error)?;
            if !self
                .automation
                .compare_elements(&element, &focused)
                .map_err(native_error)?
            {
                return Err(AutomationError::PermissionDenied { reason: "keyboard target is not the observed focused control; focus it explicitly and observe again".into() });
            }
        } else if kind == TargetActionKind::Pointer {
            let point = target.point.ok_or(AutomationError::StaleElement)?;
            driver_windows::check_point(point)?;
            let hit = unsafe {
                WindowFromPoint(windows::Win32::Foundation::POINT {
                    x: point.x,
                    y: point.y,
                })
            };
            if unsafe { GetAncestor(hit, GA_ROOT) } != hwnd {
                return Err(AutomationError::PermissionDenied {
                    reason: "pointer target is occluded by another window".into(),
                });
            }
        }
        let policy_element = if kind == TargetActionKind::Pointer {
            let point = target.point.ok_or(AutomationError::StaleElement)?;
            let hit = self
                .automation
                .element_from_point(uiautomation::types::Point::new(point.x, point.y))
                .map_err(native_error)?;
            if !self.is_descendant(&hit, &root)? {
                return Err(AutomationError::StaleElement);
            }
            if let Some(expected) = target.element {
                let element = self.resolve_element(&expected.element_ref)?;
                if !self.is_descendant(&hit, &element)? {
                    return Err(AutomationError::PermissionDenied {
                        reason: "pointer target is occluded by another control".into(),
                    });
                }
            }
            hit
        } else if let Some(expected) = target.element {
            self.resolve_element(&expected.element_ref)?
        } else {
            self.automation
                .get_focused_element()
                .map_err(native_error)?
        };
        let title = window.title().map_err(native_error)?;
        let source_url = self.target_document_url(&policy_element);
        if let crate::automation::policy::Decision::Deny { reason } =
            crate::automation::policy::evaluate_hard_target(
                crate::automation::policy::HardTargetFacts {
                    bundle_id: target.app.bundle_id.as_deref(),
                    process_name: Some(&target.app.display_name),
                    window_title: Some(&title),
                    target_url: source_url.as_deref(),
                },
            )
        {
            return Err(AutomationError::PermissionDenied { reason });
        }
        crate::automation::execution::check_live_window(&target.app.display_name, Some(title))
    }

    fn focus_action_target(&self, target: &ActionTargetContext<'_>) -> Result<()> {
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};
        let id = u32::try_from(
            target
                .surface
                .window_id
                .ok_or(AutomationError::StaleElement)?,
        )
        .map_err(native_error)?;
        self.checked_window(target.app, id)?;
        let hwnd = native_window(id);
        if !unsafe { SetForegroundWindow(hwnd) }.as_bool() {
            return Err(AutomationError::PermissionDenied {
                reason: "Windows refused explicit application activation".into(),
            });
        }
        let reference = target
            .element
            .map(|e| &e.element_ref)
            .unwrap_or(&target.root.element_ref);
        let element = self.resolve_element(reference)?;
        element.set_focus().map_err(native_error)?;
        if unsafe { GetForegroundWindow() } != hwnd {
            return Err(AutomationError::PermissionDenied {
                reason: "explicit focus did not select the requested window".into(),
            });
        }
        Ok(())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            operations: OperationCapabilities {
                strict_background_window: None,
                strict_background_window_slots: None,
                strict_background_window_find: None,
                app_sessions: true,
                window_op: false,
                element_click: true,
                element_scroll: true,
                invoke_patterns: vec![
                    "invoke",
                    "toggle",
                    "value",
                    "selectionItem",
                    "expandCollapse",
                    "scrollItem",
                ]
                .into_iter()
                .map(str::to_string)
                .collect(),
            },
            platform: Platform::Windows,
            has_uia: true,
            has_input_sim: true,
            has_screenshot: true,
            has_events: true,    // Native focus / structure / property UIA handlers.
            has_a11y_tree: true, // UIA exposes a full element tree.
            has_window_info: true,
            linux_session: None,
            monitors: screenshot::list_monitors(),
        }
    }

    fn get_focus(&self) -> Result<ElementInfo> {
        let elt =
            self.automation
                .get_focused_element()
                .map_err(|e| AutomationError::BackendError {
                    message: format!("get_focused_element: {e}"),
                })?;
        let mut info = describe(&elt);
        info.element_ref = self.retain(elt);
        Ok(info)
    }

    fn list_applications(&self) -> Result<Vec<ResolvedApplication>> {
        let windows = xcap::Window::all().map_err(native_error)?;
        let mut apps = std::collections::BTreeMap::new();
        for window in windows {
            let Ok(pid) = window.pid() else { continue };
            apps.entry(pid).or_insert_with(|| ResolvedApplication {
                bundle_id: None,
                path: process_path(pid),
                display_name: process_name(pid)
                    .or_else(|| window.app_name().ok())
                    .unwrap_or_else(|| pid.to_string()),
                process_id: pid,
            });
        }
        Ok(apps.into_values().collect())
    }

    fn resolve_application(
        &self,
        locator: &AppLocator,
        allow_launch: bool,
    ) -> Result<ResolvedApplication> {
        if matches!(locator, AppLocator::BundleId { .. }) {
            return Err(AutomationError::UnsupportedPlatform);
        }
        let resolve = || -> Result<Option<ResolvedApplication>> {
            let matches: Vec<_> = self
                .list_applications()?
                .into_iter()
                .filter(|app| locator.names(app))
                .collect();
            match matches.len() {
                0 => Ok(None),
                1 => Ok(matches.into_iter().next()),
                _ => Err(AutomationError::BackendError {
                    message: "application locator is ambiguous; choose an executable path".into(),
                }),
            }
        };
        if let Some(app) = resolve()? {
            return Ok(app);
        }
        if !allow_launch {
            return Err(AutomationError::ElementNotFound);
        }
        let AppLocator::Path { path } = locator else {
            return Err(AutomationError::UnsupportedPlatform);
        };
        if !std::path::Path::new(path).is_absolute() || !std::path::Path::new(path).is_file() {
            return Err(AutomationError::BackendError {
                message: "application path must be an existing absolute executable".into(),
            });
        }
        let mut child = std::process::Command::new(path)
            .spawn()
            .map_err(native_error)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if let Some(app) = resolve()? {
                // Reap the launcher asynchronously without terminating the app.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(app);
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Err(AutomationError::ElementNotFound)
    }

    fn read_application_tree(
        &self,
        app: &ResolvedApplication,
        window: Option<u32>,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        let window = self.application_window(app, window)?;
        let id = window.id().map_err(native_error)?;
        driver_windows::bring_window(native_window(id))?;
        let root = self.window_root(id)?;
        if root.get_process_id().ok() != Some(app.process_id) {
            return Err(AutomationError::StaleElement);
        }
        self.read_window_tree(
            &root,
            app,
            window.title().ok(),
            TreeBudget::from_opts(opts.max_depth),
        )
    }

    fn read_post_action_tree(
        &self,
        app: &ResolvedApplication,
        root: &ElementRef,
        opts: TreeOpts,
    ) -> Result<CollectedTree> {
        let root = self.resolve_element(root)?;
        if root.get_process_id().ok() != Some(app.process_id) {
            return Err(AutomationError::StaleElement);
        }
        self.read_window_tree(
            &root,
            app,
            locator::name(&root),
            TreeBudget::from_opts(opts.max_depth),
        )
    }

    fn application_window_binding(
        &self,
        app: &ResolvedApplication,
        window: Option<u32>,
    ) -> Result<ElementInfo> {
        let window = self.application_window(app, window)?;
        let id = window.id().map_err(native_error)?;
        driver_windows::bring_window(native_window(id))?;
        let root = self.window_root(id)?;
        let mut info = describe(&root);
        info.process_name = Some(app.display_name.clone());
        info.window_title = window.title().ok();
        info.element_ref = self.retain(root);
        Ok(info)
    }

    fn front_window(&self, process_id: u32) -> Result<FrontWindow> {
        use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GA_ROOT};
        let foreground = unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) };
        // `EnumWindows` lists windows front to back.
        let windows: Vec<(u32, xcap::Window)> = xcap::Window::all()
            .map_err(native_error)?
            .into_iter()
            .filter(|window| {
                window.pid().ok() == Some(process_id) && window.is_minimized().ok() == Some(false)
            })
            .filter_map(|window| Some((window.id().ok()?, window)))
            .collect();
        windows
            .iter()
            .find(|(id, _)| native_window(*id) == foreground)
            .or_else(|| windows.first())
            .map(|(id, window)| FrontWindow {
                id: u64::from(*id),
                title: window.title().ok().filter(|title| !title.is_empty()),
            })
            .ok_or(AutomationError::ElementNotFound)
    }

    fn screenshot_application(
        &self,
        app: &ResolvedApplication,
        window: Option<WindowHint<'_>>,
        opts: ScreenshotOpts,
    ) -> Result<ApplicationScreenshot> {
        if opts.region.is_some() {
            return Err(AutomationError::UnsupportedPlatform);
        }
        let hint_id = match window {
            Some(WindowHint::Native(id)) => {
                Some(u32::try_from(id).map_err(|_| AutomationError::StaleElement)?)
            }
            Some(WindowHint::Element(info)) => {
                let element = self.resolve_element(&info.element_ref)?;
                let handle = element.get_native_window_handle().map_err(native_error)?;
                let hwnd: windows::Win32::Foundation::HWND = handle.into();
                if hwnd.0.is_null() {
                    return Err(AutomationError::StaleElement);
                }
                Some(hwnd.0 as usize as u32)
            }
            None => None,
        };
        let window = self.application_window(app, hint_id)?;
        driver_windows::check_window(native_window(window.id().map_err(native_error)?))?;
        let bounds = Rect {
            x: window.x().map_err(native_error)?,
            y: window.y().map_err(native_error)?,
            width: i32::try_from(window.width().map_err(native_error)?).unwrap_or(i32::MAX),
            height: i32::try_from(window.height().map_err(native_error)?).unwrap_or(i32::MAX),
        };
        if bounds.width <= 0 || bounds.height <= 0 || window.is_minimized().map_err(native_error)? {
            return Err(AutomationError::BackendError {
                message: "target window is minimized or empty".into(),
            });
        }
        let shot = screenshot::capture_window(&window, &opts)?;
        Ok(ApplicationScreenshot {
            screenshot: shot,
            window_id: Some(u64::from(window.id().map_err(native_error)?)),
            display_id: window
                .current_monitor()
                .ok()
                .and_then(|monitor| monitor.id().ok())
                .map(|id| id.to_string()),
            logical_bounds: bounds,
            // Windows input and xcap bounds are both physical desktop pixels.
            scale_factor: 1.0,
        })
    }

    fn read_tree(&self, root: Option<ElementRef>, opts: TreeOpts) -> Result<Vec<ElementInfo>> {
        let root_elt = if let Some(r) = root {
            self.resolve_element(&r)?
        } else {
            self.automation
                .get_root_element()
                .map_err(|e| AutomationError::BackendError {
                    message: format!("get_root_element: {e}"),
                })?
        };
        self.walk(&root_elt, opts.max_depth.unwrap_or(2))
    }

    fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        driver_windows::check_primary()?;
        screenshot::capture_primary(&opts)
    }

    fn subscribe_events(&self, filter: EventFilter) -> Result<SubscriptionId> {
        let scope = filter
            .scope
            .as_ref()
            .map(|reference| self.resolve_element(reference))
            .transpose()?;
        self.events.subscribe(&filter, scope)
    }
    fn unsubscribe(&self, sub: SubscriptionId) -> Result<()> {
        self.events.unsubscribe(&sub)
    }

    fn read_text_selection(&self) -> Result<Option<TextSelectionSnapshot>> {
        let focused = self.automation.get_focused_element().map_err(|error| {
            AutomationError::BackendError {
                message: format!("get_focused_element: {error}"),
            }
        })?;
        let pid = focused.get_process_id().ok();
        let source_process = pid.and_then(process_name);
        let secure_field = focused.is_password().unwrap_or(true);
        let (window_title, source_url) = self.selection_window_and_url(&focused, !secure_field);
        if super::shared::credential_window::selection_context_is_sensitive(
            source_process.as_deref(),
            window_title.as_deref(),
            secure_field,
        ) {
            return Err(AutomationError::PermissionDenied {
                reason: "focused window contains a credential control".into(),
            });
        }
        let Some((_container, ranges)) =
            text_selection::selected_ranges(&self.automation, &focused)
        else {
            return Ok(None);
        };
        let Some(text) = text_selection::selected_text(&ranges) else {
            return Ok(None);
        };
        let mut snapshot = build_text_selection(
            &text,
            source_process.as_deref().unwrap_or("Unknown"),
            window_title.as_deref(),
            text_selection::last_visible_bounds(&ranges),
        );
        if let Some(snapshot) = snapshot.as_mut() {
            snapshot.source_pid = pid;
            snapshot.source_url = source_url;
        }
        Ok(snapshot)
    }

    fn selection_preflight(&self) -> Result<SelectionPreflight> {
        use uiautomation::patterns::UIValuePattern;

        let focused = self.automation.get_focused_element().map_err(|error| {
            AutomationError::BackendError {
                message: format!("get_focused_element: {error}"),
            }
        })?;
        let secure_field = focused.is_password().unwrap_or(true);
        let source_subrole = focused
            .get_control_type()
            .ok()
            .map(|control_type| format!("{control_type:?}"));
        let editable = !secure_field
            && focused
                .get_pattern::<UIValuePattern>()
                .ok()
                .and_then(|pattern| pattern.is_readonly().ok())
                .is_some_and(|read_only| !read_only);
        let (window_title, source_url) = self.selection_window_and_url(&focused, !secure_field);
        let pid = focused.get_process_id().ok();
        Ok(SelectionPreflight {
            pid,
            process_name: pid.and_then(process_name),
            window_title,
            source_url,
            source_subrole,
            editable,
            secure_field,
            trusted: true,
        })
    }

    fn cursor_position(&self) -> Result<Point> {
        input::cursor_position()
    }

    fn pick_at_point(&self, point: Point) -> Result<ElementInfo> {
        let elt = self
            .automation
            .element_from_point(uiautomation::types::Point::new(point.x, point.y))
            .map_err(|e| AutomationError::BackendError {
                message: format!("element_from_point({}, {}): {e}", point.x, point.y),
            })?;
        let mut info = describe(&elt);
        info.element_ref = match self.recipe(&elt) {
            Some(recipe) => ElementRef(recipe.encode()),
            None => self.retain(elt),
        };
        Ok(info)
    }
}

impl UiaBackend {
    /// How to find `element` again without its handle. A picked reference is
    /// written down and used later, also after a restart.
    fn recipe(&self, element: &uiautomation::UIElement) -> Option<ElementLocator> {
        let walker = self.automation.get_raw_view_walker().ok()?;
        let desktop = self.automation.get_root_element().ok()?;
        let mut window = element.clone();
        for _ in 0..64 {
            let parent = walker.get_parent(&window).ok()?;
            if self.automation.compare_elements(&parent, &desktop).ok()? {
                // The control may run in another process than its window; the
                // recipe starts at the window.
                let pid = window.get_process_id().ok()?;
                return locator::locator_for_element_in_window(
                    &self.automation,
                    element,
                    &window,
                    pid,
                    process_name(pid).as_deref(),
                );
            }
            window = parent;
        }
        None
    }

    /// Depth-bounded walk in pre-order. The nodes are flat (`children = None`).
    fn walk(&self, root: &uiautomation::UIElement, max_depth: u32) -> Result<Vec<ElementInfo>> {
        let condition = self
            .automation
            .create_true_condition()
            .map_err(native_error)?;
        let mut out = Vec::new();
        let mut read = Vec::new();
        let mut pending = vec![(root.clone(), 0)];
        while let Some((element, depth)) = pending.pop() {
            if depth < max_depth {
                let children = element
                    .find_all(TreeScope::Children, &condition)
                    .map_err(native_error)?;
                pending.extend(children.into_iter().rev().map(|child| (child, depth + 1)));
            }
            let mut info = describe(&element);
            let reference = self.elements.lock().mint();
            info.element_ref = ElementRef(reference.clone());
            out.push(info);
            read.push((reference, element));
        }
        self.elements.lock().insert_snapshot(read);
        Ok(out)
    }
}

#[cfg(test)]
mod selection_preflight_tests {
    use super::web_document_url;

    #[test]
    fn source_url_only_comes_from_a_document_control() {
        assert_eq!(
            web_document_url(Some("Document"), "https://example.com/path"),
            Some("https://example.com/path".into())
        );
        assert_eq!(
            web_document_url(Some("Edit"), "https://example.com/path"),
            None
        );
        assert_eq!(web_document_url(Some("Document"), "file:///private"), None);
    }
}
