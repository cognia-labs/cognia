//! macOS AXAPI back-end.
//!
//! ADR-0020 W2 closed the parity gap with the Windows UIA backend for the
//! Anthropic `computer_20251124` action surface:
//!
//!   - **Input primitives**: every method on `AutomationBackend` that the
//!     model can reach (`click` / `mouse_move` / `drag` / `scroll` /
//!     `mouse_button` / `hold_key` / `cursor_position`) is implemented
//!     via `enigo`. `send_keys` walks the shared keymap IR so modifier
//!     chords (`ctrl+shift+t`) work — pre-W2 they hard-failed.
//!   - **Read-only metadata**: `get_focus` / `find` / `pick_at_point`
//!     shell out to `osascript` (frontmost app + window title via System
//!     Events). Results are cached for 250ms so a flurry of
//!     `Whitelist::matches` calls during a single tool turn doesn't
//!     re-fork the shell. Locator support is restricted to
//!     `processName` / `windowTitleContains`; deeper AXUIElement tree
//!     walking is out of scope for the minimum-viable surface.
//!
//! ADR-0020 cross-platform bounded subset (macOS): `read_tree` / `find` walk the
//! frontmost application's AX element subtree through `raw::AxElement` (over
//! `objc2-application-services`), capped through the shared `tree_shape` helper
//! (depth + node budget).
//! `capabilities()` therefore reports `hasA11yTree: true`.
//!
//! The macOS follow-up (see `ax/raw.rs`) closed the "only window name" gap that
//! made the tree useless in practice:
//!
//!   - **AX trust gate** — an untrusted process gets `kAXErrorAPIDisabled` on
//!     every read, i.e. an empty tree. `read_tree` now fails loudly with an
//!     actionable message (and pops the system prompt) instead.
//!   - **Web-a11y activation** — Chromium / WebKit / Electron apps (Cognia's own
//!     WKWebView included) don't publish their web-content tree until an AT
//!     client sets `AXManualAccessibility` / `AXEnhancedUserInterface`.
//!   - **Focused-window root** — `AXWindows[0]` is often an empty helper window;
//!     the walk now roots at `AXFocusedWindow` / `AXMainWindow`.
//!   - **Rich nodes** — role, subrole (→ `class_name`), identifier (→
//!     `automation_id`), enabled/focused, a name fallback chain, and geometry
//!     (`AXPosition`/`AXSize` → `bounding_rect`).
//!
//! Coordinate hit-testing (`pick_at_point`) still resolves to the focused window
//! via osascript, and element-targeted actions (`invoke_pattern` / `window_op`
//! by ref) remain unsupported: a stable, re-resolvable element ref is the harder
//! follow-on.

pub(crate) mod background;
#[cfg(feature = "tauri-host")]
pub(crate) mod dictation;
pub(crate) mod locator;
mod observer;
pub(crate) mod raw;
pub(crate) mod screen_capture;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use enigo::{Direction, Enigo, Keyboard, Mouse, Settings};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;
use once_cell::sync::Lazy;

use crate::automation::backend::{
    validate_live_element, validate_live_surface, ActionTargetContext, TargetActionKind,
};
use crate::automation::backend::{ApplicationScreenshot, AutomationBackend, SelectionPreflight};
use crate::automation::background::{denied, WindowFacts};
use crate::automation::platform::shared::element_locator;
use crate::automation::platform::shared::keymap::{parse_chord, KeyToken, Modifier, NamedKey};
use crate::automation::platform::shared::screenshot;
use crate::automation::platform::shared::tree_shape::{self, TreeBudget};
use crate::automation::policy::{evaluate_hard_target, Decision, HardTargetFacts};
use crate::automation::selection::{build_text_selection, TextSelectionSnapshot};
use crate::automation::session::{AppLocator, ResolvedApplication, UiSurface};
use crate::automation::types::*;

use raw::AxElement;

#[derive(Default)]
pub struct AxBackend {
    /// The one observer thread, started on the first subscription and stopped
    /// when the last one goes away. Interior mutability because the trait takes
    /// `&self`; nothing here awaits, so no guard ever crosses a suspend point.
    events: Mutex<Option<observer::AxObserverHandle>>,
    subscriptions: observer::Subscriptions,
    elements: Mutex<HashMap<String, AxElement>>,
    capture_stream: Mutex<Option<screen_capture::ActiveWindowCapture>>,
    next_subscription: AtomicU64,
}

impl AxBackend {
    fn bound_window(&self, target: &ActionTargetContext<'_>) -> Result<(AxElement, UiSurface)> {
        let id = target
            .surface
            .window_id
            .ok_or(AutomationError::StaleElement)?;
        let window = xcap::Window::all()
            .map_err(|e| AutomationError::BackendError {
                message: e.to_string(),
            })?
            .into_iter()
            .find(|window| {
                window.id().ok().map(u64::from) == Some(id)
                    && window.pid().ok() == Some(target.app.process_id)
                    && window.is_minimized().ok() == Some(false)
            })
            .ok_or(AutomationError::StaleElement)?;
        let bounds = Rect {
            x: window.x().map_err(capture_error)?,
            y: window.y().map_err(capture_error)?,
            width: i32::try_from(window.width().map_err(capture_error)?).map_err(capture_error)?,
            height: i32::try_from(window.height().map_err(capture_error)?)
                .map_err(capture_error)?,
        };
        let title = window.title().map_err(capture_error)?;
        let app = AxElement::application(target.app.process_id);
        let mut matches = app
            .windows()
            .unwrap_or_default()
            .into_iter()
            .filter(|candidate| {
                raw::read_rect(candidate) == Some(bounds)
                    && candidate.title().as_deref() == Some(title.as_str())
            });
        let root = matches.next().ok_or(AutomationError::StaleElement)?;
        if matches.next().is_some() {
            return Err(AutomationError::StaleElement);
        }
        let observed_root = self.resolve_element(&target.root.element_ref)?;
        if !raw::same_element(&root, &observed_root) {
            return Err(AutomationError::StaleElement);
        }
        let monitor = window.current_monitor().map_err(capture_error)?;
        let surface = UiSurface {
            window_id: Some(id),
            display_id: Some(monitor.id().map_err(capture_error)?.to_string()),
            logical_bounds: bounds,
            scale_factor: f64::from(monitor.scale_factor().map_err(capture_error)?),
            ..target.surface.clone()
        };
        Ok((root, surface))
    }

    fn foreground_element_center(&self, element: &AxElement) -> Result<Point> {
        let pid = raw::element_pid(element).ok_or(AutomationError::StaleElement)?;
        let target = raw::read_rect(element).ok_or(AutomationError::StaleElement)?;
        let focused = raw::focused_window(&AxElement::application(pid))
            .and_then(|window| raw::read_rect(&window));
        crate::automation::platform::shared::pointer::foreground_center(
            pid,
            raw::system_wide_focused_pid(),
            raw::belongs_to_focused_window(element, pid),
            target,
            focused,
        )
    }

    pub fn new() -> std::result::Result<Self, String> {
        Ok(Self::default())
    }

    fn read_tree_for_application(
        &self,
        pid: u32,
        process_name: Option<&str>,
        mut budget: TreeBudget,
        observation_deadline: Option<Instant>,
    ) -> Result<Vec<ElementInfo>> {
        screen_off_prepare(pid)?;
        let app = AxElement::application(pid);
        raw::set_messaging_timeout(&app, 0.25);
        raw::activate_web_a11y(&app);
        if observation_deadline.is_none() {
            let deadline = Instant::now() + Duration::from_secs(1);
            while !raw::has_visible_windows(&app) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(25));
            }
        } else if !raw::has_visible_windows(&app) {
            return Err(AutomationError::StaleElement);
        }
        let root = raw::resolve_window_root(&app);
        // Keep native identities across app observations. Expired bindings
        // refuse rather than replaying onto a replacement native control.
        {
            let mut elements = self.elements.lock().map_err(poisoned)?;
            if elements.len() > 50_000 {
                elements.clear();
            }
        }
        // The live-handle map stays as a same-process fast path (a ref acted on
        // right after the tree read skips the replay), but it is no longer the
        // ONLY way to resolve a ref: `resolve_element` falls back to replaying
        // the locator recipe, so a ref survives the next `read_tree` clearing
        // this map.
        let to_info = |element: &AxElement| {
            let mut info = ax_element_to_info(element, Some(pid), process_name);
            let handle_key = format!(
                "macos|pid={pid}|element={:x}",
                raw::element_identity(element)
            );
            if let Ok(mut elements) = self.elements.lock() {
                elements.insert(handle_key.clone(), element.clone());
            }
            info.element_ref = ElementRef(handle_key);
            info
        };
        let children = |element: &AxElement, limit: usize| -> Vec<AxElement> {
            raw::read_children_page(element, 0, limit)
        };
        if let Some(deadline) = observation_deadline {
            budget.max_duration = deadline
                .checked_duration_since(Instant::now())
                .ok_or(AutomationError::StaleElement)?;
        }
        let mut tree = tree_shape::walk_tree(&root, budget, &to_info, &children);
        // A partial post-action tree would report every unvisited node as
        // removed. Let the worker report unknown until the next snapshot.
        if observation_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(AutomationError::BackendError {
                message: "post-action observation exceeded its time budget".into(),
            });
        }

        // Stamp re-resolvable locators over the materialized tree. Derived from
        // the already-read fields, so this costs zero extra AX round-trips —
        // building each locator by walking up `AXParent` would be
        // O(nodes x depth) cross-process messages on a 25 000-node budget.
        // The live handles keep their old keys in `self.elements`, keyed by the
        // pointer identity, so both resolution paths stay available.
        let mut base = locator::locator_for_window_root(pid, process_name, None);
        base.capture_id = Some(uuid::Uuid::new_v4().to_string());
        let old_refs = tree_element_refs(&tree);
        element_locator::assign_locators(&mut tree, &base);
        let new_refs = tree_element_refs(&tree);
        let mut elements = self.elements.lock().map_err(poisoned)?;
        for (old, new) in old_refs.into_iter().zip(new_refs) {
            if let Some(element) = elements.get(&old.0).cloned() {
                elements.insert(new.0, element);
            }
        }
        Ok(vec![tree])
    }

    /// Resolve a ref to a live element.
    ///
    /// Two paths, in order:
    ///   1. **Live-handle cache** — a pointer-keyed handle from the most recent
    ///      `read_tree`. Free, but only valid until the next tree read clears
    ///      the map.
    ///   2. **Locator replay** — decode the ancestry recipe and walk it against
    ///      the live tree. This is what makes a ref outlive the cache, and what
    ///      makes refs from `find` / `pick_at_point` / `get_focus` actionable at
    ///      all; before Epic 5 those minted strings that were never cached and
    ///      so could only ever return `StaleElement`.
    ///
    /// A ref that is neither cached nor a decodable locator is stale — legacy
    /// `macos|pid=…` strings from a previous build land here and are refused
    /// rather than guessed at.
    fn resolve_element(&self, element_ref: &ElementRef) -> Result<AxElement> {
        if let Some(cached) = self
            .elements
            .lock()
            .map_err(poisoned)?
            .get(&element_ref.0)
            .cloned()
        {
            screen_off_element(&cached)?;
            return Ok(cached);
        }
        match element_locator::ElementLocator::decode(&element_ref.0) {
            Some(loc) if loc.capture_id.is_none() => {
                let element = locator::resolve_locator(&loc)?;
                screen_off_element(&element)?;
                Ok(element)
            }
            _ => Err(AutomationError::StaleElement),
        }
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
        let Some(element) = raw::focused_ui_element(&AxElement::application(app.process_id)) else {
            return Ok(None);
        };
        let Some(locator) = locator::locator_for_element(
            &element,
            app.process_id,
            Some(&app.display_name),
            app.bundle_id.as_deref(),
        ) else {
            return Ok(None);
        };
        let _ = locator;
        let reference = ElementRef(format!("macos-focus:{}", uuid::Uuid::new_v4()));
        self.elements
            .lock()
            .map_err(poisoned)?
            .insert(reference.0.clone(), element);
        Ok(Some(reference))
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
        if let crate::automation::policy::Decision::Deny { reason } =
            crate::automation::policy::evaluate_hard_target(
                crate::automation::policy::HardTargetFacts {
                    bundle_id: target.app.bundle_id.as_deref(),
                    process_name: Some(&target.app.display_name),
                    window_title: live_title.as_deref(),
                    target_url: policy_element.and_then(raw::web_area_url).as_deref(),
                },
            )
        {
            return Err(AutomationError::PermissionDenied { reason });
        }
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

    fn focus_action_target(&self, target: &ActionTargetContext<'_>) -> Result<()> {
        let (window, _) = self.bound_window(target)?;
        let element = target
            .element
            .map(|e| self.resolve_element(&e.element_ref))
            .transpose()?
            .unwrap_or_else(|| window.clone());
        autoreleasepool(|_| {
            raw::activate_application(&AxElement::application(target.app.process_id)).map_err(
                |error| AutomationError::BackendError {
                    message: format!("AXFrontmost failed: {error}"),
                },
            )?;
            raw::perform_action(&window, "AXRaise").map_err(|error| {
                AutomationError::BackendError {
                    message: format!("AXRaise failed: {error}"),
                }
            })?;
            if !raw::same_element(&element, &window) {
                raw::focus_element(&element).map_err(|error| AutomationError::BackendError {
                    message: format!("AXFocused failed: {error}"),
                })?;
            }
            wait_for_focus(target.app.process_id, &window, &element, |_| true)
        })
    }

    fn deliver_synthetic(
        &self,
        target: &ActionTargetContext<'_>,
        action: &crate::automation::session::UiAction,
    ) -> std::result::Result<(), crate::automation::backend::NativeDeliveryError> {
        use crate::automation::session::UiAction;
        let generation = screen_off_input_generation()?;
        let guard = |context: &ActionTargetContext<'_>, kind| {
            screen_off_input_continues(generation)?;
            self.validate_action_target(context, kind)
        };
        let mut e = enigo_new()?;
        let emitted = std::cell::Cell::new(false);
        let result = (|| -> Result<()> {
            match action {
                UiAction::TypeText { text } => {
                    for character in text.chars() {
                        guard(target, TargetActionKind::Keyboard)?;
                        emitted.set(true);
                        e.text(&character.to_string())
                            .map_err(input_err("type_text"))?;
                    }
                    Ok(())
                }
                UiAction::PressKey { chord } => {
                    let tokens = parse_chord(&chord.0).map_err(capture_error)?;
                    let keys = tokens
                        .iter()
                        .map(|token| match token {
                            KeyToken::Modifier(modifier) => modifier_to_enigo(*modifier),
                            KeyToken::Named(named) => named_to_enigo(*named),
                            KeyToken::Char(character) => enigo::Key::Unicode(*character),
                        })
                        .collect::<Vec<_>>();
                    crate::automation::platform::shared::keymap::with_held_inputs(
                        &mut e,
                        &keys,
                        || guard(target, TargetActionKind::Keyboard),
                        |e, key| {
                            emitted.set(true);
                            e.key(*key, Direction::Press)
                                .map_err(input_err("key press"))
                        },
                        |e, key| {
                            e.key(*key, Direction::Release)
                                .map_err(input_err("key release"))
                        },
                        |_| Ok(()),
                    )
                }
                UiAction::Click { button, count } => {
                    let point =
                        screen_off_point(target.point.ok_or(AutomationError::StaleElement)?)?;
                    let count = count.unwrap_or(1);
                    if !(1..=3).contains(&count) {
                        return Err(AutomationError::BackendError {
                            message: "click count must be between 1 and 3".into(),
                        });
                    }
                    guard(target, TargetActionKind::Pointer)?;
                    emitted.set(true);
                    e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
                        .map_err(input_err("mouse move"))?;
                    for index in 0..count {
                        crate::automation::platform::shared::keymap::with_held_inputs(
                            &mut e,
                            &[to_enigo_button(*button)],
                            || guard(target, TargetActionKind::Pointer),
                            |e, selected| {
                                e.button(*selected, Direction::Press)
                                    .map_err(input_err("mouse press"))
                            },
                            |e, selected| {
                                e.button(*selected, Direction::Release)
                                    .map_err(input_err("mouse release"))
                            },
                            |_| Ok(()),
                        )?;
                        if index + 1 < count {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    Ok(())
                }
                UiAction::Scroll { opts } => {
                    let point =
                        screen_off_point(target.point.ok_or(AutomationError::StaleElement)?)?;
                    guard(target, TargetActionKind::Pointer)?;
                    emitted.set(true);
                    e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
                        .map_err(input_err("mouse move"))?;
                    send_scroll(&mut e, opts.clone(), || {
                        guard(target, TargetActionKind::Pointer)
                    })
                }
                UiAction::Drag { to, opts } => {
                    let from = target.point.ok_or(AutomationError::StaleElement)?;
                    crate::automation::platform::shared::pointer::drag(
                        &mut (e, false),
                        from,
                        *to,
                        opts.clone(),
                        |(e, held), point| {
                            let context = ActionTargetContext {
                                point: Some(point),
                                element: if *held { None } else { target.element },
                                ..*target
                            };
                            guard(&context, TargetActionKind::Pointer)?;
                            emitted.set(true);
                            let point = screen_off_point(point)?;
                            e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
                                .map_err(input_err("drag move"))
                        },
                        |(e, held), selected, transition| {
                            if transition == ButtonTransition::Down {
                                guard(target, TargetActionKind::Pointer)?;
                                *held = true;
                            } else if !*held {
                                return Ok(());
                            }
                            let result = e
                                .button(
                                    to_enigo_button(Some(selected)),
                                    if transition == ButtonTransition::Down {
                                        Direction::Press
                                    } else {
                                        Direction::Release
                                    },
                                )
                                .map_err(input_err("drag button"));
                            if transition == ButtonTransition::Up && result.is_ok() {
                                *held = false;
                            }
                            result
                        },
                        std::thread::sleep,
                    )
                }
                _ => Err(AutomationError::UnsupportedPlatform),
            }
        })();
        result.map_err(|error| crate::automation::backend::NativeDeliveryError {
            error,
            may_have_delivered: emitted.get(),
        })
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
            has_a11y_tree: true, // bounded AX subtree via read_tree/find (ADR-0020 subset).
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
        if let Some(app) = find_running_application(locator) {
            return Ok(app);
        }
        if !allow_launch {
            return Err(AutomationError::ElementNotFound);
        }
        let mut command = std::process::Command::new("/usr/bin/open");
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
        let output = command
            .output()
            .map_err(|error| AutomationError::BackendError {
                message: format!("launch application: {error}"),
            })?;
        if !output.status.success() {
            return Err(AutomationError::BackendError {
                message: format!(
                    "launch application failed: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            });
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Some(app) = find_running_application(locator) {
                return Ok(app);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Err(AutomationError::BackendError {
            message: "application launched but did not become observable within 5 seconds".into(),
        })
    }

    fn read_tree(&self, _root: Option<ElementRef>, opts: TreeOpts) -> Result<Vec<ElementInfo>> {
        // Reading another process's AX tree requires this process to be trusted
        // for the Accessibility API. Untrusted, every attribute read returns
        // kAXErrorAPIDisabled and the walk would silently yield an empty tree —
        // fail loudly with an actionable message (and pop the system prompt once).
        if !raw::is_trusted() {
            raw::prompt_trust();
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted — enable Cognia in \
                         System Settings › Privacy & Security › Accessibility, then retry"
                    .into(),
            });
        }
        // Walk the frontmost application's focused-window subtree, depth- and
        // node-capped via the shared budget. We resolve the pid from the same
        // osascript snapshot the metadata path uses, then drive the AX accessors.
        // Element refs are observability-only (role/title) — they aren't
        // re-resolvable to a live AXUIElement, hence no element-targeted actions.
        let snap = read_focused_window()?;
        let Some(pid) = snap.pid else {
            return Err(AutomationError::BackendError {
                message: "no frontmost application pid".into(),
            });
        };
        self.read_tree_for_application(
            pid,
            snap.process_name.as_deref(),
            TreeBudget::from_opts(opts.max_depth),
            None,
        )
    }

    fn read_application_tree(
        &self,
        app: &ResolvedApplication,
        opts: TreeOpts,
    ) -> Result<Vec<ElementInfo>> {
        if !raw::is_trusted() {
            raw::prompt_trust();
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted".into(),
            });
        }
        self.read_tree_for_application(
            app.process_id,
            Some(app.display_name.as_str()),
            TreeBudget::from_opts(opts.max_depth),
            None,
        )
    }

    fn read_post_action_tree(&self, app: &ResolvedApplication) -> Result<Vec<ElementInfo>> {
        if !raw::is_trusted() {
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted".into(),
            });
        }
        // Spend at most one AX messaging timeout on the walk. An individual
        // native call already in progress can still finish after the budget.
        self.read_tree_for_application(
            app.process_id,
            Some(&app.display_name),
            TreeBudget::DEFAULT,
            Some(Instant::now() + Duration::from_millis(250)),
        )
    }

    fn screenshot_application(
        &self,
        app: &ResolvedApplication,
        window_hint: Option<&ElementInfo>,
        opts: ScreenshotOpts,
    ) -> Result<ApplicationScreenshot> {
        screen_capture::capture_application_window(
            &self.capture_stream,
            app.process_id,
            window_hint,
            &opts,
        )
    }

    fn application_window_binding(&self, app: &ResolvedApplication) -> Result<ElementInfo> {
        if !raw::is_trusted() {
            return Err(AutomationError::PermissionDenied {
                reason: "macOS Accessibility permission not granted".into(),
            });
        }
        let application = AxElement::application(app.process_id);
        raw::set_messaging_timeout(&application, 0.25);
        let root = raw::resolve_window_root(&application);
        if root.role().as_deref() != Some("AXWindow") {
            return Err(AutomationError::StaleElement);
        }
        let mut info = ax_element_to_info(&root, Some(app.process_id), Some(&app.display_name));
        let key = format!("native-session-window:{}", uuid::Uuid::new_v4());
        let mut elements = self.elements.lock().map_err(poisoned)?;
        if elements.len() > 50_000 {
            elements.clear();
        }
        elements.insert(key.clone(), root);
        info.element_ref = ElementRef(key);
        Ok(info)
    }

    fn find(&self, locator: &Locator) -> Result<Option<ElementRef>> {
        // Materialize the bounded frontmost-window subtree, then delegate the
        // (cross-platform) matching to tree_shape. This now satisfies
        // name / name_contains / control_type constraints — not just
        // processName / windowTitleContains as the pre-subset metadata path did.
        let trees = self.read_tree(None, TreeOpts::default())?;
        for tree in &trees {
            if let Some(found) = tree_shape::find_in_tree(tree, locator) {
                return Ok(Some(found));
            }
        }
        Ok(None)
    }

    fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        screen_capture::capture_display(&opts)
    }

    fn click(&self, target: ClickTarget, opts: ClickOpts) -> Result<()> {
        if opts.modifier.is_some() {
            return Err(AutomationError::UnsupportedPlatform);
        }
        match target {
            ClickTarget::Element { element_ref } => {
                let element = self.resolve_element(&element_ref)?;
                if crate::automation::platform::shared::pointer::native_click_eligible(&opts) {
                    match raw::perform_action(&element, "AXPress") {
                        Ok(()) => return Ok(()),
                        Err(error)
                            if opts.native_only
                                && error
                                    != objc2_application_services::AXError::ActionUnsupported.0 =>
                        {
                            return Err(AutomationError::BackendError {
                                message: format!("AXPress failed: {error}"),
                            });
                        }
                        _ => {}
                    }
                }
                if opts.native_only {
                    return Err(AutomationError::UnsupportedPlatform);
                }
                let center = self.foreground_element_center(&element)?;
                self.click(
                    ClickTarget::Point {
                        x: center.x,
                        y: center.y,
                    },
                    opts,
                )
            }
            ClickTarget::Point { x, y } => {
                let Point { x, y } = screen_off_point(Point { x, y })?;
                let generation = screen_off_input_generation()?;
                let mut e = enigo_new()?;
                e.move_mouse(x, y, enigo::Coordinate::Abs)
                    .map_err(input_err("mouse move"))?;
                let button = to_enigo_button(opts.button);
                let count = opts
                    .count
                    .unwrap_or(if opts.double.unwrap_or(false) { 2 } else { 1 });
                for i in 0..count.max(1) {
                    screen_off_input_continues(generation)?;
                    crate::automation::platform::shared::keymap::with_held_inputs(
                        &mut e,
                        &[button],
                        || screen_off_input_continues(generation),
                        |e, button| {
                            e.button(*button, Direction::Press)
                                .map_err(input_err("click.press"))
                        },
                        |e, button| {
                            e.button(*button, Direction::Release)
                                .map_err(input_err("click.release"))
                        },
                        |_| Ok(()),
                    )?;
                    if i + 1 < count {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
                Ok(())
            }
        }
    }

    fn type_text(&self, text: &str, opts: TypeOpts) -> Result<()> {
        if let Some(target) = opts.target {
            let element = self.resolve_element(&target)?;
            raw::perform_action(&element, "AXRaise").ok();
        }
        let generation = screen_off_input_generation()?;
        let mut e = enigo_new()?;
        if crate::automation::virtual_display::driver_macos::target()
            .map_err(|e| AutomationError::BackendError {
                message: e.to_string(),
            })?
            .is_some()
        {
            for character in text.chars() {
                screen_off_input_continues(generation)?;
                e.text(&character.to_string())
                    .map_err(input_err("type_text"))?;
            }
            Ok(())
        } else {
            e.text(text).map_err(input_err("type_text"))
        }
    }

    fn send_keys(&self, chord: &KeyChord) -> Result<()> {
        let tokens = parse_chord(&chord.0).map_err(|e| AutomationError::BackendError {
            message: format!("send_keys: {e}"),
        })?;
        let mut e = enigo_new()?;
        send_chord(&mut e, &tokens, Duration::ZERO)
    }

    fn invoke_pattern(
        &self,
        target: ElementRef,
        pattern: PatternKind,
        args: serde_json::Value,
    ) -> Result<serde_json::Value> {
        let element = self.resolve_element(&target)?;
        match pattern {
            PatternKind::Invoke | PatternKind::Toggle | PatternKind::SelectionItem => {
                raw::perform_action(&element, "AXPress")
            }
            PatternKind::Value => {
                let value = args
                    .get("value")
                    .and_then(|value| value.as_str())
                    .ok_or_else(|| AutomationError::BackendError {
                        message: "AX value action requires a string `value`".into(),
                    })?;
                raw::set_string_value(&element, "AXValue", value)
            }
            PatternKind::Text => {
                let start = args
                    .get("start")
                    .and_then(|value| value.as_u64())
                    .ok_or_else(|| AutomationError::BackendError {
                        message: "AX text selection requires `start`".into(),
                    })? as usize;
                let end = args
                    .get("end")
                    .and_then(|value| value.as_u64())
                    .ok_or_else(|| AutomationError::BackendError {
                        message: "AX text selection requires `end`".into(),
                    })? as usize;
                raw::set_selected_text_range(&element, start, end)
            }
            PatternKind::ExpandCollapse => raw::perform_action(&element, "AXPress"),
            PatternKind::ScrollItem => raw::perform_action(&element, "AXScrollToVisible"),
            PatternKind::RangeValue | PatternKind::Window | PatternKind::Transform => {
                return Err(AutomationError::UnsupportedPlatform);
            }
        }
        .map_err(|error| AutomationError::BackendError {
            message: format!("AX semantic action failed with AXError {error}"),
        })?;
        Ok(serde_json::Value::Null)
    }

    fn window_op(&self, _t: ElementRef, _op: WindowOp) -> Result<()> {
        Err(AutomationError::UnsupportedPlatform)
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
                    .filter(|locator| locator.capture_id.is_none())
                    .or_else(|| locator::locator_for_element(&element, pid, None, None))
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

    fn mouse_move(&self, point: Point) -> Result<()> {
        let point = screen_off_point(point)?;
        let mut e = enigo_new()?;
        e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
            .map_err(input_err("mouse_move"))
    }

    fn drag(&self, from: Point, to: Point, opts: DragOpts) -> Result<()> {
        let from = screen_off_point(from)?;
        let to = screen_off_point(to)?;
        let generation = screen_off_input_generation()?;
        let mut e = enigo_new()?;
        crate::automation::platform::shared::pointer::drag(
            &mut e,
            from,
            to,
            opts,
            |e, point| {
                screen_off_input_continues(generation)?;
                e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
                    .map_err(input_err("drag.move"))
            },
            |e, button, transition| {
                if transition == ButtonTransition::Down {
                    screen_off_input_continues(generation)?;
                }
                e.button(
                    to_enigo_button(Some(button)),
                    match transition {
                        ButtonTransition::Down => Direction::Press,
                        ButtonTransition::Up => Direction::Release,
                    },
                )
                .map_err(input_err("drag.button"))
            },
            std::thread::sleep,
        )
    }

    fn scroll(&self, target: ScrollTarget, opts: ScrollOpts) -> Result<()> {
        let generation = screen_off_input_generation()?;
        let mut e = enigo_new()?;
        let point = match target {
            ScrollTarget::Point { x, y } => Point { x, y },
            ScrollTarget::Element { element_ref } => {
                let element = self.resolve_element(&element_ref)?;
                self.foreground_element_center(&element)?
            }
        };
        let point = screen_off_point(point)?;
        e.move_mouse(point.x, point.y, enigo::Coordinate::Abs)
            .map_err(input_err("scroll.move"))?;
        send_scroll(&mut e, opts, || screen_off_input_continues(generation))
    }

    fn hold_key(&self, chord: &KeyChord, duration_ms: u32) -> Result<()> {
        let tokens = parse_chord(&chord.0).map_err(|e| AutomationError::BackendError {
            message: format!("hold_key: {e}"),
        })?;
        let mut e = enigo_new()?;
        send_chord(
            &mut e,
            &tokens,
            Duration::from_millis(u64::from(duration_ms)),
        )
    }

    fn mouse_button(&self, button: MouseButton, transition: ButtonTransition) -> Result<()> {
        let mut e = if transition_is_gated(transition) {
            enigo_new()?
        } else {
            enigo_ungated()?
        };
        let b = to_enigo_button(Some(button));
        let dir = match transition {
            ButtonTransition::Down => Direction::Press,
            ButtonTransition::Up => Direction::Release,
        };
        e.button(b, dir).map_err(input_err("mouse_button"))
    }

    fn cursor_position(&self) -> Result<Point> {
        // A read posts nothing, so the screen-off input gate does not apply.
        let e = enigo_ungated()?;
        let (x, y) = e.location().map_err(input_err("cursor_position"))?;
        Ok(Point { x, y })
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
        // Before Epic 5 this handed back `macos|role=…|title=…`, which was never
        // in the handle cache and so could not be clicked, typed into, or
        // measured — picking an element produced a ref you could only look at.
        if let Some(pid) = pid {
            if let Some(loc) = locator::locator_for_element(&element, pid, process_name, None) {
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

fn capture_error(error: impl std::fmt::Display) -> AutomationError {
    AutomationError::BackendError {
        message: error.to_string(),
    }
}

fn tree_element_refs(tree: &ElementInfo) -> Vec<ElementRef> {
    let mut refs = Vec::new();
    let mut stack = vec![tree];
    while let Some(node) = stack.pop() {
        refs.push(node.element_ref.clone());
        if let Some(children) = &node.children {
            stack.extend(children.iter().rev());
        }
    }
    refs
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

/// Only for events that must reach the OS whatever the screen-off state:
/// reads, and releasing a button pressed earlier. A refused mouse-up would
/// leave the button held on the physical display after a kill switch or
/// idle release (`drag` and `send_chord` already release unconditionally).
fn enigo_ungated() -> Result<Enigo> {
    Enigo::new(&Settings::default()).map_err(|e| AutomationError::BackendError {
        message: format!("enigo init failed: {e}"),
    })
}

fn transition_is_gated(transition: ButtonTransition) -> bool {
    transition == ButtonTransition::Down
}

fn to_enigo_button(b: Option<MouseButton>) -> enigo::Button {
    match b.unwrap_or(MouseButton::Left) {
        MouseButton::Left => enigo::Button::Left,
        MouseButton::Right => enigo::Button::Right,
        MouseButton::Middle => enigo::Button::Middle,
    }
}

fn input_err(label: &'static str) -> impl Fn(enigo::InputError) -> AutomationError {
    move |e| AutomationError::BackendError {
        message: format!("{label}: {e}"),
    }
}

// The wire contract uses wheel units (120 per notch); Enigo takes notches.
fn send_scroll(e: &mut impl Mouse, opts: ScrollOpts, guard: impl Fn() -> Result<()>) -> Result<()> {
    for (delta, axis) in [
        (opts.dy, enigo::Axis::Vertical),
        (opts.dx, enigo::Axis::Horizontal),
    ] {
        if delta != 0 {
            guard()?;
            e.scroll(
                crate::automation::platform::shared::pointer::wheel_notches(delta),
                axis,
            )
            .map_err(input_err("scroll"))?;
        }
    }
    Ok(())
}

/// Press modifiers, fire / hold the main key, release modifiers. When
/// `hold` is `Duration::ZERO` the main key fires once (W2 `send_keys`);
/// otherwise the main key is pressed-and-held for `hold` then released
/// (W2 `hold_key`). All errors propagate through the same
/// `BackendError` channel.
fn send_chord(e: &mut Enigo, tokens: &[KeyToken], hold: Duration) -> Result<()> {
    let generation = screen_off_input_generation()?;
    let mut modifiers: Vec<enigo::Key> = Vec::new();
    let mut main: Option<enigo::Key> = None;
    for tok in tokens {
        match tok {
            KeyToken::Modifier(m) => modifiers.push(modifier_to_enigo(*m)),
            KeyToken::Named(n) => main = Some(named_to_enigo(*n)),
            KeyToken::Char(c) => main = Some(enigo::Key::Unicode(*c)),
        }
    }
    let Some(main_key) = main else {
        return Err(AutomationError::BackendError {
            message: "chord has no main key".into(),
        });
    };
    modifiers.push(main_key);
    crate::automation::platform::shared::keymap::with_held_inputs(
        e,
        &modifiers,
        || screen_off_input_continues(generation),
        |e, key| {
            e.key(*key, Direction::Press)
                .map_err(input_err("chord.press"))
        },
        |e, key| {
            e.key(*key, Direction::Release)
                .map_err(input_err("chord.release"))
        },
        |_| {
            let deadline = Instant::now() + hold;
            while Instant::now() < deadline {
                std::thread::sleep(
                    Duration::from_millis(25)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
                screen_off_input_continues(generation)?;
            }
            Ok(())
        },
    )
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
                Some(ResolvedApplication {
                    bundle_id,
                    path,
                    display_name,
                    process_id: process_id as u32,
                })
            })
            .collect::<Vec<_>>();
        applications.sort_by(|left, right| {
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

fn find_running_application(locator: &AppLocator) -> Option<ResolvedApplication> {
    running_applications()
        .into_iter()
        .find(|application| match locator {
            AppLocator::BundleId { bundle_id } => application
                .bundle_id
                .as_deref()
                .is_some_and(|candidate| candidate.eq_ignore_ascii_case(bundle_id)),
            AppLocator::Path { path } => application.path.as_deref() == Some(path.as_str()),
            AppLocator::DisplayName { display_name } => {
                application.display_name.eq_ignore_ascii_case(display_name)
            }
        })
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
        Some(pid) => ElementRef(
            locator::locator_for_window_root(pid, snap.process_name.as_deref(), None).encode(),
        ),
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
    fn scroll_adapter_receives_notches_and_stops_on_guard_denial() {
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
                unreachable!()
            }
        }
        let mut recorder = Recorder::default();
        for dy in [120, 1, -120] {
            send_scroll(&mut recorder, ScrollOpts { dx: 0, dy }, || Ok(())).unwrap();
        }
        assert_eq!(
            recorder.0,
            vec![
                (1, enigo::Axis::Vertical),
                (1, enigo::Axis::Vertical),
                (-1, enigo::Axis::Vertical)
            ]
        );
        let before = recorder.0.len();
        assert!(
            send_scroll(&mut recorder, ScrollOpts { dx: 120, dy: 120 }, || Err(
                AutomationError::StaleElement
            ))
            .is_err()
        );
        assert_eq!(recorder.0.len(), before);
    }

    #[test]
    fn evicted_native_capture_binding_is_never_replayed() {
        let backend = AxBackend::default();
        let mut locator = element_locator::ElementLocator::new(
            element_locator::LocatorBackend::Macos,
            element_locator::AppIdentity {
                pid: 999_999,
                bundle_id: None,
                process_name: None,
            },
        );
        locator.capture_id = Some("expired-capture".into());
        assert!(matches!(
            backend.resolve_element(&ElementRef(locator.encode())),
            Err(AutomationError::StaleElement)
        ));
    }
    #[test]
    fn virtual_display_releasing_a_button_is_never_gated() {
        assert!(super::transition_is_gated(ButtonTransition::Down));
        assert!(!super::transition_is_gated(ButtonTransition::Up));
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

        let roots = backend
            .read_application_tree(&application, TreeOpts::default())
            .unwrap();
        let root = roots.first().expect("one window root");
        assert!(root.control_type.is_some(), "the root has an AXRole");
        assert_eq!(root.process_id, Some(pid));

        // Tree refs are locator recipes (the handle cache is keyed by pointer
        // identity), so resolving one replays its path against the live tree.
        let child = root
            .children
            .as_ref()
            .and_then(|children| children.first())
            .expect("the window root has children");
        let replayed = backend.resolve_element(&child.element_ref).unwrap();
        assert_eq!(raw::element_pid(&replayed), Some(pid));
        assert_eq!(replayed.role(), child.control_type);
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
