//! Worker thread that owns the active back-end.
//!
//! Why a dedicated OS thread rather than `spawn_blocking` per call:
//!
//! - Windows UIA initializes COM on `UIAutomation::new()`. Holding a single
//!   thread keeps COM alive without re-init churn.
//! - UIA event callbacks fire on the COM thread; having a stable home thread
//!   lets us forward them through a channel without re-entering async land
//!   from arbitrary contexts.
//! - The trait stays `Send` without forcing back-ends to be `Sync` —
//!   internal mutability is fine because the worker is the only caller.
//!
//! The wire format is a `Request` enum sent over an mpsc channel; each
//! variant carries an inline `oneshot::Sender` so the caller can `.await`
//! the reply.

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Instant;

use serde_json::json;
use tokio::sync::oneshot;

use super::backend::{
    ActionTargetContext, AutomationBackend, NativeDelivery, NativeDeliveryError, SemanticAction,
    TargetActionKind, WindowHint,
};
use super::background::{
    denied, Reply, WindowFacts, WindowOp as StrictWindowOp, WindowRequest, WindowScope,
};
use super::execution::OnlyWindow;
use super::host::{self, AppHandle};
use super::permission::{ScreenshotScalingSettings, TargetMeta};
use super::platform::shared::tree_shape::{self, CollectedTree, TreeCut};
use super::policy::{self, Decision, HardTargetFacts};
use super::selection::TextSelectionSnapshot;
use super::session::{
    ActionDelivery, ActionEvidence, ActionMethod, ActionPolicyDecision, ActionRequest,
    ActionResult, ActionStatus, ActionStrategy, ActionTarget, AfterAction, AppLocator,
    ApplicationWindowChoice, CapturedUiState, CoordinateSpace, DeliveryDisposition, DeliveryEngine,
    ElementHandle, ExpandedElements, GetAppStateOptions, PreparedAction, RunningApplication,
    SessionError, UiAction, UiSessionManager, UiStateRevision, UiSurface, UiTreeNode, ZoomedRegion,
};
use super::types::*;
use super::virtual_display::screen_use::check_screen;

/// Max panic restarts allowed inside `RESTART_WINDOW`. Hitting the cap
/// emits `automation:worker-dead` and exits the loop — subsequent IPCs
/// will land `AutomationError::Internal { message: "worker dead" }` via
/// channel-closed. Three matches the "fail-twice-fall-back-once" pattern
/// the rest of the subsystem uses (subscription credential watcher,
/// connector outbound runner).
pub const MAX_RESTARTS_PER_WINDOW: u32 = 3;
/// Rolling window length for the restart counter (seconds).
pub const RESTART_WINDOW_SECS: u64 = 60;

/// Inputs of one `get_app_state` capture, carried by `Request::GetAppState`.
struct AppStateRequest {
    session_id: String,
    turn_binding: String,
    locator: AppLocator,
    options: GetAppStateOptions,
    /// `AutomationSettings::redact_screenshots`. The credential-window
    /// probe itself runs next to the capture, on this thread.
    redact_credential_windows: bool,
    /// `AutomationSettings::screenshot_scaling`. Bounds the frame the
    /// caller is shown. The captured frame is kept as the zoom source.
    scaling: ScreenshotScalingSettings,
}

/// Single union of every backend call. Each variant carries its own reply
/// channel because Tauri commands are async — the worker can't be made async
/// (it must own a non-Send COM state on Windows), so we hop via channels.
enum Request {
    Strict {
        req: Box<WindowRequest>,
        approved: Option<Box<WindowFacts>>,
        probe: Option<Arc<super::wait::Probe>>,
        reply: oneshot::Sender<Result<Reply>>,
    },
    ReleaseWindow {
        scope: WindowScope,
        reference: String,
        reply: oneshot::Sender<()>,
    },
    Cleanup,
    Scoped {
        _queued: super::execution::QueueSlot,
        admission: super::execution::Admission,
        request: Box<Request>,
    },
    Capabilities {
        reply: oneshot::Sender<Capabilities>,
    },
    GetFocus {
        reply: oneshot::Sender<Result<ElementInfo>>,
    },
    ListApps {
        reply: oneshot::Sender<Result<Vec<RunningApplication>>>,
    },
    ReadTree {
        root: Option<ElementRef>,
        opts: TreeOpts,
        reply: oneshot::Sender<Result<Vec<ElementInfo>>>,
    },
    Screenshot {
        opts: ScreenshotOpts,
        reply: oneshot::Sender<Result<Screenshot>>,
    },
    PinChatCopilotWindow {
        redact_credential_windows: bool,
        reply: oneshot::Sender<Result<ChatCopilotTarget>>,
    },
    CaptureChatCopilotWindow {
        target: ChatCopilotTarget,
        reply: oneshot::Sender<Result<FrontmostWindowCapture>>,
    },
    SubscribeEvents {
        filter: EventFilter,
        reply: oneshot::Sender<Result<SubscriptionId>>,
    },
    Unsubscribe {
        sub: SubscriptionId,
        reply: oneshot::Sender<Result<()>>,
    },
    CursorPosition {
        reply: oneshot::Sender<Result<Point>>,
    },
    PickAtPoint {
        point: Point,
        reply: oneshot::Sender<Result<ElementInfo>>,
    },
    ReadTextSelection {
        reply: oneshot::Sender<Result<Option<TextSelectionSnapshot>>>,
    },
    SelectionPreflight {
        reply: oneshot::Sender<Result<crate::automation::backend::SelectionPreflight>>,
    },
    GetAppState {
        request: AppStateRequest,
        reply: oneshot::Sender<Result<UiStateRevision>>,
    },
    QueryElements {
        session_id: String,
        lineage_id: String,
        revision: u64,
        locator: Locator,
        limit: usize,
        reply: oneshot::Sender<Result<Vec<UiTreeNode>>>,
    },
    ExpandElement {
        handle: ElementHandle,
        continuation_token: Option<String>,
        limit: usize,
        reply: oneshot::Sender<Result<ExpandedElements>>,
    },
    PreviewAction {
        request: ActionRequest,
        reply: oneshot::Sender<Result<super::session::ActionPreview>>,
    },
    PerformAction {
        request: ActionRequest,
        turn_binding: String,
        reply: oneshot::Sender<Result<ActionResult>>,
    },
    ZoomRegion {
        session_id: String,
        lineage_id: String,
        revision: u64,
        region: Rect,
        reply: oneshot::Sender<Result<ZoomedRegion>>,
    },
    Shutdown,
}

impl Request {
    fn is_mutation(&self) -> bool {
        if let Self::Strict { req, approved, .. } = self {
            return approved.is_some() && matches!(req.op, StrictWindowOp::Act { .. });
        }
        matches!(self, Self::PerformAction { .. })
    }
    fn refuse(self, error: AutomationError) {
        match self {
            Self::Strict { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ReleaseWindow { .. } => {}
            Self::GetFocus { reply, .. } | Self::PickAtPoint { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ListApps { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ReadTree { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Screenshot { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::PinChatCopilotWindow { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::CaptureChatCopilotWindow { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Unsubscribe { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::SubscribeEvents { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::CursorPosition { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ReadTextSelection { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::SelectionPreflight { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::GetAppState { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::QueryElements { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ExpandElement { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::PreviewAction { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::PerformAction { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ZoomRegion { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Scoped { request, .. } => request.refuse(error),
            Self::Capabilities { .. } | Self::Cleanup | Self::Shutdown => {}
        }
    }
}

/// Handle the renderer-facing layer holds. Cheap to clone; the underlying
/// `Sender` is reference-counted by tokio.
#[derive(Clone)]
pub struct AutomationHandle {
    waits: super::wait::Registry,
    tx: tokio::sync::mpsc::Sender<Request>,
    execution: super::execution::ExecutionControl,
    engine: Arc<super::session_engine::EngineHost>,
    /// Bumped each time a panic replaces the backend, which drops every native
    /// event subscription the old one held.
    backend_generation: Arc<AtomicU64>,
    _thread: Arc<ThreadJoiner>,
}

/// A selection-event subscription and the backend it was made on.
#[derive(Debug, Clone)]
pub struct SelectionEventSubscription {
    id: SubscriptionId,
    backend_generation: u64,
}

struct ThreadJoiner(Option<JoinHandle<()>>);

impl Drop for ThreadJoiner {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            // Best-effort join — we already sent Shutdown via the channel.
            let _ = h.join();
        }
    }
}

/// Spawns the worker thread and returns a handle.
pub struct Worker;

impl Worker {
    /// Spawn the worker thread without panic-restart wiring. Equivalent
    /// to `spawn_with_app(None, builder)` and kept for tests / callers
    /// that don't have a Tauri `AppHandle` in scope (the existing
    /// `AutomationProxy::tests` stub handle is one such case).
    ///
    /// The `builder` closure runs *on* the worker thread, so the
    /// back-end is allowed to hold `!Send` resources (Windows UIA's COM
    /// pointer is the canonical example). `Fn` (not `FnOnce`) because
    /// ADR-0020 W1 reinit-on-panic invokes it again after a panic.
    pub fn spawn<F>(builder: F) -> AutomationHandle
    where
        F: Fn() -> Box<dyn AutomationBackend> + Send + 'static,
    {
        Self::spawn_with_app(None, builder)
    }

    /// ADR-0020 W1 — same as `spawn` but with a Tauri `AppHandle` so the
    /// worker can emit `automation:worker-restart` /
    /// `automation:worker-dead` events when the backend panics.
    pub fn spawn_with_app<F>(app: Option<AppHandle>, builder: F) -> AutomationHandle
    where
        F: Fn() -> Box<dyn AutomationBackend> + Send + 'static,
    {
        Self::spawn_with_resources(app, None, true, builder)
    }

    pub fn spawn_with_resources<F>(
        app: Option<AppHandle>,
        binary: Option<std::path::PathBuf>,
        initially_enabled: bool,
        builder: F,
    ) -> AutomationHandle
    where
        F: Fn() -> Box<dyn AutomationBackend> + Send + 'static,
    {
        let engine = Arc::new(super::session_engine::EngineHost::new(
            binary,
            app.is_some(),
        ));
        let worker_engine = engine.clone();
        let execution = super::execution::ExecutionControl::with_enabled(initially_enabled);
        engine.attach_execution(execution.clone());
        let worker_execution = execution.clone();
        let backend_generation = Arc::new(AtomicU64::new(0));
        let worker_generation = backend_generation.clone();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Request>(64);
        let wake_sender = tx.downgrade();
        execution.set_waker(Arc::new(move || {
            if let Some(sender) = wake_sender.upgrade() {
                let _ = sender.try_send(Request::Cleanup);
            }
        }));
        let thread = thread::Builder::new()
            .name("automation-worker".into())
            .spawn(move || {
                let mut backend = builder();
                let mut sessions = UiSessionManager::default();
                let mut session_engine =
                    super::session_engine::SessionEngine::new(worker_engine.clone());
                let mut restart_count: u32 = 0;
                let mut window_start = Instant::now();
                let mut stop_notified = None;
                // Drain the channel synchronously. We're not in async land here;
                // `blocking_recv` is exactly what we want.
                while let Some(req) = rx.blocking_recv() {
                    #[cfg(target_os = "macos")]
                    session_engine.windows.prune();
                    sessions.prune();
                    session_engine.retain_sessions(|session| sessions.holds(session));
                    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        dispatch(&*backend, &mut sessions, &mut session_engine, req)
                    }));
                    match result {
                        Ok(DispatchControl::Continue) => {
                            if let Some(epoch) = worker_execution.settled_stop_epoch() {
                                if stop_notified != Some(epoch) {
                                    if let Some(handle) = app.as_ref() {
                                        let _ = host::emit(
                                            handle,
                                            "automation:execution-settled",
                                            &json!({ "settled": true, "epoch": epoch }),
                                        );
                                    }
                                    stop_notified = Some(epoch);
                                }
                            } else {
                                stop_notified = None;
                            }
                            continue;
                        }
                        Ok(DispatchControl::Stop) => break,
                        Err(panic) => {
                            worker_execution.revoke_all();
                            let panic_message = panic_payload_to_string(&panic);
                            if window_start.elapsed().as_secs() > RESTART_WINDOW_SECS {
                                restart_count = 0;
                                window_start = Instant::now();
                            }
                            restart_count = restart_count.saturating_add(1);
                            if let Some(handle) = app.as_ref() {
                                let _ = host::emit(
                                    handle,
                                    "automation:worker-restart",
                                    &json!({
                                        "attempt": restart_count,
                                        "panic_message": panic_message,
                                    }),
                                );
                            }
                            if restart_count > MAX_RESTARTS_PER_WINDOW {
                                if let Some(handle) = app.as_ref() {
                                    let _ = host::emit(
                                        handle,
                                        "automation:worker-dead",
                                        &json!({
                                            "panic_message": panic_message,
                                        }),
                                    );
                                }
                                break;
                            }
                            // The panicked backend's state may be corrupt;
                            // drop + rebuild via the builder closure.
                            backend = builder();
                            worker_generation.fetch_add(1, Ordering::SeqCst);
                            sessions = UiSessionManager::default();
                            session_engine =
                                super::session_engine::SessionEngine::new(worker_engine.clone());
                        }
                    }
                }
                worker_execution.revoke_all();
            })
            .expect("spawn automation worker thread");

        AutomationHandle {
            waits: Default::default(),
            tx,
            execution,
            engine,
            backend_generation,
            _thread: Arc::new(ThreadJoiner(Some(thread))),
        }
    }
}

/// Returned by `dispatch` to tell the worker loop whether to keep
/// draining requests. `Shutdown` requests yield `Stop`; everything else
/// yields `Continue`.
enum DispatchControl {
    Continue,
    Stop,
}

/// Coerce a `Box<dyn Any + Send>` payload (what `catch_unwind` returns) to
/// a readable string for diagnostics. Handles the two common payload
/// shapes (`&str` and `String`) and falls back to `"<non-string panic>"`
/// for everything else.
fn panic_payload_to_string(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else if let Some(s) = payload.downcast_ref::<&'static str>() {
        s.to_string()
    } else {
        "<non-string panic>".into()
    }
}

/// Dispatch one request against the active backend. Extracted out of
/// `Worker::spawn_with_app` so `catch_unwind` can target one closure
/// boundary instead of wrapping every match arm individually.
fn dispatch(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    engine: &mut super::session_engine::SessionEngine,
    req: Request,
) -> DispatchControl {
    // Observation can enable renderer accessibility. It needs the same lease
    // as explicit input while an old executor is still recovering.
    if !matches!(
        &req,
        Request::Scoped { .. }
            | Request::ReleaseWindow { .. }
            | Request::Unsubscribe { .. }
            | Request::Cleanup
            | Request::Shutdown
            | Request::Capabilities { .. }
    ) {
        if let Err(error) = engine.check_native() {
            req.refuse(error);
            return DispatchControl::Continue;
        }
    }
    if matches!(&req, Request::PerformAction { .. }) {
        if let Err(error) = engine.check() {
            req.refuse(error);
            return DispatchControl::Continue;
        }
    }
    match req {
        Request::Cleanup => {}
        Request::Scoped {
            admission,
            request,
            _queued,
        } => {
            drop(_queued);
            let _delivery = match admission
                .enter_delivery()
                .and_then(|delivery| check_screen(&admission).map(|()| delivery))
            {
                Ok(delivery) => delivery,
                Err(error) => {
                    request.refuse(error);
                    return DispatchControl::Continue;
                }
            };
            return dispatch(backend, sessions, engine, *request);
        }
        Request::Capabilities { reply } => {
            let mut caps = backend.capabilities();
            if engine.uses_candidate() || engine.check_native().is_err() {
                caps.operations.strict_background_window = None;
                caps.operations.strict_background_window_slots = None;
                caps.operations.strict_background_window_find = None;
            }
            let _ = reply.send(caps);
        }
        Request::ReleaseWindow {
            scope,
            reference,
            reply,
        } => {
            #[cfg(target_os = "macos")]
            engine.windows.release(&scope, &reference);
            #[cfg(not(target_os = "macos"))]
            let _ = (scope, reference);
            let _ = reply.send(());
        }
        Request::Strict {
            req,
            approved,
            probe,
            reply,
        } => {
            #[cfg(target_os = "macos")]
            let result = if engine.uses_candidate() || reply.is_closed() {
                Err(denied())
            } else {
                engine
                    .windows
                    .run(&req, approved.as_deref(), probe.as_deref())
            };
            #[cfg(not(target_os = "macos"))]
            let result = {
                let _ = (req, approved, probe);
                Err(AutomationError::UnsupportedPlatform)
            };
            let _ = reply.send(result);
        }
        Request::GetFocus { reply } => {
            let _ = reply.send(backend.get_focus());
        }
        Request::ListApps { reply } => {
            let _ = reply.send(list_running(backend));
        }
        Request::ReadTree { root, opts, reply } => {
            let _ = reply.send(backend.read_tree(root, opts));
        }
        Request::Screenshot { opts, reply } => {
            let _ = reply.send(backend.screenshot(opts));
        }
        Request::PinChatCopilotWindow {
            redact_credential_windows,
            reply,
        } => {
            let credential_focused = redact_credential_windows
                && super::platform::shared::credential_window::is_credential_window_focused();
            let _ = reply.send(pin_chat_copilot_window(
                backend,
                std::process::id(),
                credential_focused,
            ));
        }
        Request::CaptureChatCopilotWindow { target, reply } => {
            let _ = reply.send(capture_chat_copilot_window(
                backend,
                std::process::id(),
                target,
            ));
        }
        Request::SubscribeEvents { filter, reply } => {
            // Nobody left to hold the id means nobody will ever release it.
            if let Err(Ok(orphan)) = reply.send(backend.subscribe_events(filter)) {
                let _ = backend.unsubscribe(orphan);
            }
        }
        Request::Unsubscribe { sub, reply } => {
            let _ = reply.send(backend.unsubscribe(sub));
        }
        // A caller that stopped waiting no longer wants the user's screen
        // looked at, and these reads can each block on another application. One
        // stalled read must not be followed by a queue of abandoned ones.
        Request::CursorPosition { reply } if reply.is_closed() => drop(reply),
        Request::ReadTextSelection { reply } if reply.is_closed() => drop(reply),
        Request::SelectionPreflight { reply } if reply.is_closed() => drop(reply),
        Request::CursorPosition { reply } => {
            let _ = reply.send(backend.cursor_position());
        }
        Request::PickAtPoint { point, reply } => {
            let _ = reply.send(backend.pick_at_point(point));
        }
        Request::ReadTextSelection { reply } => {
            let _ = reply.send(backend.read_text_selection());
        }
        Request::SelectionPreflight { reply } => {
            let _ = reply.send(backend.selection_preflight());
        }
        Request::GetAppState { request, reply } => {
            let _ = reply.send(capture_app_state_with_engine(
                backend, sessions, request, engine,
            ));
        }
        Request::QueryElements {
            session_id,
            lineage_id,
            revision,
            locator,
            limit,
            reply,
        } => {
            let result = check_observed(sessions, &session_id).and_then(|()| {
                sessions
                    .query_elements(&session_id, &lineage_id, revision, &locator, limit)
                    .map_err(map_session_error)
            });
            let _ = reply.send(result);
        }
        Request::ZoomRegion {
            session_id,
            lineage_id,
            revision,
            region,
            reply,
        } => {
            let result = check_observed(sessions, &session_id).and_then(|()| {
                sessions
                    .zoom_region(&session_id, &lineage_id, revision, region)
                    .map_err(map_session_error)
            });
            let _ = reply.send(result);
        }
        Request::ExpandElement {
            handle,
            continuation_token,
            limit,
            reply,
        } => {
            let result = check_observed(sessions, &handle.session_id).and_then(|()| {
                sessions
                    .expand_element(&handle, continuation_token.as_deref(), limit)
                    .map_err(map_session_error)
            });
            let _ = reply.send(result);
        }
        Request::PreviewAction { request, reply } => {
            let _ = reply.send(sessions.preview_action(&request).map_err(map_session_error));
        }
        Request::PerformAction {
            request,
            turn_binding,
            reply,
        } => {
            let action_started = Instant::now();
            let before_revision = match &request.target {
                ActionTarget::Element { handle } => handle.revision,
                ActionTarget::Pixel { target } => target.revision,
            };
            let panic_engine = if engine.uses_candidate()
                && matches!(request.target, ActionTarget::Element { .. })
                && !matches!(request.action, UiAction::Focus)
            {
                DeliveryEngine::AgentDesktop
            } else {
                DeliveryEngine::Native
            };
            match std::panic::catch_unwind(AssertUnwindSafe(|| {
                perform_session_action_with_engine(
                    backend,
                    sessions,
                    request,
                    &turn_binding,
                    engine,
                )
            })) {
                Ok(result) => {
                    let _ = reply.send(result);
                }
                Err(panic) => {
                    let _ = reply.send(Ok(ActionResult {
                        delivery: Some(ActionDelivery {
                            engine: panic_engine,
                            disposition: DeliveryDisposition::Uncertain,
                            mechanism: None,
                            verification_scope: None,
                            replay_allowed: false,
                        }),
                        status: ActionStatus::Unknown,
                        method: None,
                        before_revision,
                        after_revision: None,
                        evidence: vec![ActionEvidence {
                            kind: "workerPanic".into(),
                            message: "native action interrupted by a panic; inspect effects and observe again before another action".into(),
                            revision: Some(before_revision),
                        }],
                        policy_decision: ActionPolicyDecision { allowed: true, reason: None },
                        duration_ms: action_started.elapsed().as_millis() as u64,
                    }));
                    // Preserve the existing bounded backend-restart path.
                    std::panic::resume_unwind(panic);
                }
            }
        }
        Request::Shutdown => return DispatchControl::Stop,
    }
    DispatchControl::Continue
}

/// Stable `PermissionDenied` reasons the renderer maps to copy (ADR-0194).
pub const CHAT_COPILOT_SELF_WINDOW: &str = "chat_copilot_self_window";
pub const CHAT_COPILOT_SCREEN_RECORDING_REQUIRED: &str = "chat_copilot_screen_recording_required";
pub const CHAT_COPILOT_NO_FRONTMOST_APP: &str = "chat_copilot_no_frontmost_app";

/// The window the chat copilot captures, pinned when the shortcut fired.
///
/// Resolved BEFORE the consent prompt: answering the prompt can move focus to
/// Cognia, and re-reading focus afterwards would then capture (or refuse) the
/// wrong window. The credential check is pinned for the same reason.
#[derive(Debug, Clone)]
pub struct ChatCopilotTarget {
    pub process_id: u32,
    /// The window itself. An application can show another document before the
    /// capture runs. `None` where the platform cannot name a window.
    pub window: Option<u64>,
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    pub focus_bounds: Option<Rect>,
    pub focus_role: Option<String>,
    pub credential_focused: bool,
}

/// Pin the frontmost window as the chat copilot's target. Refuses Cognia's
/// own windows here so the user is never asked to approve capturing Cognia.
fn pin_chat_copilot_window(
    backend: &dyn AutomationBackend,
    self_pid: u32,
    credential_focused: bool,
) -> Result<ChatCopilotTarget> {
    let focus = backend.get_focus()?;
    let process_id = focus
        .process_id
        .ok_or_else(|| AutomationError::PermissionDenied {
            reason: CHAT_COPILOT_NO_FRONTMOST_APP.into(),
        })?;
    if process_id == self_pid {
        return Err(AutomationError::PermissionDenied {
            reason: CHAT_COPILOT_SELF_WINDOW.into(),
        });
    }
    let (window, title) = match backend.front_window(process_id) {
        Ok(front) => (Some(front.id), front.title),
        Err(AutomationError::UnsupportedPlatform) => (None, None),
        Err(error) => return Err(error),
    };
    Ok(ChatCopilotTarget {
        process_id,
        window,
        process_name: focus.process_name,
        window_title: title.or(focus.window_title),
        focus_bounds: focus.bounding_rect,
        focus_role: focus.control_type,
        credential_focused,
    })
}

/// ADR-0194 — capture the pinned target's window for the desktop chat
/// copilot. Refuses Cognia itself (by pid, and through the hard target list,
/// which also covers password managers and system auth), then takes the
/// per-window capture (`screenshot_application`: ScreenCaptureKit on macOS)
/// and blanks it when a credential window was focused.
pub(crate) fn capture_chat_copilot_window(
    backend: &dyn AutomationBackend,
    self_pid: u32,
    target: ChatCopilotTarget,
) -> Result<FrontmostWindowCapture> {
    let pid = target.process_id;
    if pid == self_pid {
        return Err(AutomationError::PermissionDenied {
            reason: CHAT_COPILOT_SELF_WINDOW.into(),
        });
    }
    let app = backend
        .list_applications()?
        .into_iter()
        .find(|candidate| candidate.process_id == pid)
        .unwrap_or_else(|| super::session::ResolvedApplication {
            bundle_id: None,
            path: None,
            display_name: target
                .process_name
                .clone()
                .unwrap_or_else(|| "Unknown".into()),
            process_id: pid,
        });
    if let Decision::Deny { reason } = policy::evaluate_hard_target(HardTargetFacts {
        bundle_id: app.bundle_id.as_deref(),
        process_name: Some(app.display_name.as_str()),
        window_title: target.window_title.as_deref(),
        target_url: None,
    }) {
        return Err(AutomationError::PermissionDenied { reason });
    }
    let capture = backend.screenshot_application(
        &app,
        target.window.map(WindowHint::Native),
        ScreenshotOpts::default(),
    )?;
    Ok(FrontmostWindowCapture {
        screenshot: redact_captured_frame(capture.screenshot, target.credential_focused)?,
        app_name: app.display_name,
        bundle_id: app.bundle_id,
        window_title: target.window_title,
        process_id: pid,
        logical_bounds: capture.logical_bounds,
        scale_factor: capture.scale_factor,
        redacted: target.credential_focused,
        focus_bounds: target.focus_bounds,
        focus_role: target.focus_role,
    })
}

/// Apply ADR-0020 W1 credential-window redaction to a freshly captured frame.
///
/// The redaction is baked into the frame the session STORES, not into the copy
/// that leaves the command. That distinction is the whole point: `zoom` crops
/// the stored frame, so redacting only the outgoing revision would black out a
/// password prompt in `get_app_state` and then hand back the real pixels on
/// the very next `zoom` against the same revision. The `desktop_screenshot`
/// path keeps its own redaction because it never stores anything.
pub(crate) fn redact_captured_frame(shot: Screenshot, redact: bool) -> Result<Screenshot> {
    if redact {
        super::platform::shared::screenshot::redact_screenshot(shot)
    } else {
        Ok(shot)
    }
}

/// Split a captured frame into the one the caller is shown and the one `zoom`
/// crops.
///
/// Squeezing a whole high-resolution desktop into a vision budget is what
/// collapses grounding accuracy, and sending it at native resolution instead
/// is what makes every turn expensive. Keeping both resolves the trade rather
/// than picking a side: the shown frame respects the operator's budget, and
/// nothing it threw away is lost, because `zoom` reads the captured frame.
///
/// The second copy is only retained when the scaling actually shrank
/// something. A frame already inside the budget has nothing to recover, and
/// holding a duplicate of it would be pure memory.
fn split_model_frame(
    captured: Option<Screenshot>,
    scaling: ScreenshotScalingSettings,
) -> Result<(Option<Screenshot>, Option<Screenshot>)> {
    let Some(captured) = captured else {
        return Ok((None, None));
    };
    if !scaling.enabled {
        return Ok((Some(captured), None));
    }
    let shown = super::platform::shared::screenshot::downscale_encoded(
        captured.clone(),
        scaling.max_width,
        scaling.max_height,
    )?;
    if shown.width == captured.width && shown.height == captured.height {
        return Ok((Some(captured), None));
    }
    Ok((Some(shown), Some(captured)))
}

fn capture_app_state_with_engine(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    request: AppStateRequest,
    engine: &mut super::session_engine::SessionEngine,
) -> Result<UiStateRevision> {
    engine.check()?;
    let AppStateRequest {
        session_id,
        turn_binding,
        locator,
        options,
        redact_credential_windows,
        scaling,
    } = request;
    let (requested_bundle, requested_process) = match &locator {
        AppLocator::BundleId { bundle_id } => (Some(bundle_id.as_str()), None),
        AppLocator::Path { path } => (
            None,
            std::path::Path::new(path)
                .file_stem()
                .and_then(|name| name.to_str()),
        ),
        AppLocator::DisplayName { display_name } => (None, Some(display_name.as_str())),
    };
    if let Decision::Deny { reason } = policy::evaluate_hard_target(HardTargetFacts {
        bundle_id: requested_bundle,
        process_name: requested_process,
        window_title: None,
        target_url: None,
    }) {
        return Err(AutomationError::PermissionDenied { reason });
    }
    if engine.uses_candidate() && options.allow_launch {
        return Err(AutomationError::UnsupportedPlatform);
    }
    let only = super::execution::only_window();
    let instance = match (only, options.process_id) {
        (Some(only), Some(id)) if id != only.process_id => return Err(OnlyWindow::elsewhere()),
        (Some(only), _) => Some(only.process_id),
        (None, id) => id,
    };
    let window = match (only, options.window_id) {
        (Some(only), Some(id)) if id != only.window_id => return Err(OnlyWindow::elsewhere()),
        (Some(only), _) => Some(only.window_id),
        (None, Some(_)) if instance.is_none() => {
            return Err(AutomationError::BackendError {
                message: "windowId needs the processId of the application it belongs to".into(),
            })
        }
        (None, id) => id,
    };
    let app = match instance {
        None => resolve_admitted_application(backend, &locator, options.allow_launch)?,
        // The caller chose this instance. No other one may stand in for it.
        Some(process_id) => {
            let running = backend
                .list_applications()?
                .into_iter()
                .find(|app| app.process_id == process_id);
            match running {
                Some(app) if locator.names(&app) => app,
                Some(_) if only.is_some() => return Err(OnlyWindow::elsewhere()),
                None if only.is_some() => return Err(OnlyWindow::gone()),
                _ => return Err(AutomationError::ElementNotFound),
            }
        }
    };
    // The name the caller gave need not be the one the application has.
    refuse_hard_target(&app, None)?;
    let read = if engine.uses_candidate() {
        backend
            .application_window_binding(&app, window)
            .map(|root| CollectedTree::complete(vec![root]))
    } else {
        backend.read_application_tree(
            &app,
            window,
            TreeOpts {
                max_depth: options.max_depth,
                cache_props: None,
            },
        )
    };
    let CollectedTree { mut roots, mut cut } = read.map_err(|error| match error {
        AutomationError::ElementNotFound | AutomationError::StaleElement if only.is_some() => {
            OnlyWindow::gone()
        }
        AutomationError::StaleElement if window.is_some() => AutomationError::ElementNotFound,
        error => error,
    })?;
    let window_title = roots
        .first()
        .and_then(|root| root.window_title.as_deref())
        .or_else(|| roots.first().and_then(|root| root.name.as_deref()));
    refuse_hard_target(&app, window_title)?;
    super::execution::check_target(super::session::target_meta(&app, roots.first()), &[])?;

    let application_screenshot = Some(backend.screenshot_application(
        &app,
        roots.first().map(WindowHint::Element),
        ScreenshotOpts::default(),
    )?);
    if let (Some(window), Some(capture)) = (window, &application_screenshot) {
        if let Some(only) = only {
            only.check(app.process_id, capture.window_id)?;
        } else if capture.window_id != Some(u64::from(window)) {
            return Err(AutomationError::ElementNotFound);
        }
    }
    // ADR-0020 W1 redaction happens HERE, at the capture, and not at the
    // command boundary where the operator setting is read. See
    // `redact_captured_frame` for why the distinction is load-bearing.
    let redact_now = redact_credential_windows
        && super::platform::shared::credential_window::is_credential_window_focused();
    let captured_frame = application_screenshot
        .as_ref()
        .map(|capture| capture.screenshot.clone())
        .map(|shot| redact_captured_frame(shot, redact_now))
        .transpose()?;
    // Settings -> Automation -> Behavior -> screenshot scaling. `screenshot`
    // from here on is the frame the caller is SHOWN, and `pixel_width` /
    // `pixel_height` below are read off it, which is what keeps every pixel
    // coordinate crossing this session in a single space.
    let (screenshot, zoom_source) = split_model_frame(captured_frame, scaling)?;
    let capabilities = backend.capabilities();
    let monitor = capabilities
        .monitors
        .iter()
        .find(|candidate| {
            application_screenshot
                .as_ref()
                .and_then(|capture| capture.display_id.as_deref())
                == Some(candidate.id.as_str())
        })
        .or_else(|| {
            capabilities
                .monitors
                .iter()
                .find(|candidate| candidate.is_primary)
        })
        .or_else(|| capabilities.monitors.first());
    let scale_factor = application_screenshot
        .as_ref()
        .map(|capture| capture.scale_factor)
        .filter(|scale| *scale > 0.0)
        .or_else(|| monitor.map(|candidate| f64::from(candidate.scale_factor)))
        .filter(|scale| *scale > 0.0)
        .unwrap_or(1.0);
    let pixel_width = screenshot
        .as_ref()
        .map(|shot| shot.width)
        .or_else(|| monitor.map(|candidate| candidate.width))
        .unwrap_or_default();
    let pixel_height = screenshot
        .as_ref()
        .map(|shot| shot.height)
        .or_else(|| monitor.map(|candidate| candidate.height))
        .unwrap_or_default();
    let logical_bounds = application_screenshot
        .as_ref()
        .map(|capture| capture.logical_bounds)
        .unwrap_or_else(|| {
            monitor.map_or_else(
                || {
                    roots
                        .first()
                        .and_then(|root| root.bounding_rect)
                        .unwrap_or(Rect {
                            x: 0,
                            y: 0,
                            width: i32::try_from(pixel_width).unwrap_or(i32::MAX),
                            height: i32::try_from(pixel_height).unwrap_or(i32::MAX),
                        })
                },
                |candidate| Rect {
                    x: logical_coordinate(candidate.x, scale_factor),
                    y: logical_coordinate(candidate.y, scale_factor),
                    width: logical_dimension(candidate.width, scale_factor),
                    height: logical_dimension(candidate.height, scale_factor),
                },
            )
        });
    let captured_at = screenshot
        .as_ref()
        .map(|shot| shot.captured_at)
        .unwrap_or_else(unix_time_millis);
    let input_focus = backend.input_focus(&app)?;
    let native_root = if engine.uses_candidate() {
        roots.first().cloned()
    } else {
        None
    };
    if engine.uses_candidate() {
        let window = application_screenshot
            .as_ref()
            .and_then(|capture| capture.window_id)
            .ok_or(AutomationError::StaleElement)?;
        let observed =
            engine.observe(&session_id, &app, window, options.max_depth.unwrap_or(10))?;
        roots = observed.0;
        cut = (!observed.1).then_some(TreeCut::AgentDesktopPartial);
    }
    let mut state = sessions
        .record_state(CapturedUiState {
            session_id,
            turn_binding,
            app,
            input_focus: input_focus.clone(),
            zoom_source,
            surface: UiSurface {
                window_id: application_screenshot
                    .as_ref()
                    .and_then(|capture| capture.window_id),
                display_id: application_screenshot
                    .as_ref()
                    .and_then(|capture| capture.display_id.clone())
                    .or_else(|| monitor.map(|candidate| candidate.id.clone())),
                logical_bounds,
                pixel_width,
                pixel_height,
                scale_factor,
                coordinate_space: CoordinateSpace::ScreenshotPixels,
            },
            screenshot,
            roots,
            cut,
            max_depth: options.max_depth,
            captured_at,
            max_nodes: options.max_nodes,
            projection: options.projection,
        })
        .map_err(map_session_error)?;
    if options.disable_diff {
        state.diff = None;
    }
    if !options.pinned_elements.is_empty() {
        use super::region_pick::pins::{self, PinLookupFailure};
        // The agent-desktop engine reads its own observation, whose nodes are
        // not the accessibility tree a pin resolves against.
        let resolved = if engine.uses_candidate() {
            pins::resolve_pins(&options.pinned_elements, |_| {
                Err(PinLookupFailure::Unsupported)
            })
        } else {
            pins::resolve_pins(&options.pinned_elements, pins::describe)
        };
        sessions.apply_pins(&mut state, resolved);
    }
    if engine.uses_candidate() {
        engine.record_native(
            &state,
            native_root.ok_or(AutomationError::StaleElement)?,
            input_focus,
        );
        sessions.publish_engine_metadata(&mut state, cut.is_none());
    }
    if options.one_shot {
        sessions.forget_sessions(std::slice::from_ref(&state.session_id));
    }
    Ok(state)
}

/// What runs, with the windows a caller can choose from. A window that the
/// caller could not look at is not named to it.
fn list_running(backend: &dyn AutomationBackend) -> Result<Vec<RunningApplication>> {
    let only = super::execution::only_window();
    let windows = backend.list_windows();
    Ok(backend
        .list_applications()?
        .into_iter()
        .filter(|app| only.is_none_or(|only| app.process_id == only.process_id))
        .map(|app| {
            let windows = windows
                .iter()
                .filter(|window| window.pid == app.process_id)
                .filter(|window| window.ordinary && !window.minimized)
                .filter(|window| only.is_none_or(|only| window.id == only.window_id))
                .filter(|window| {
                    refuse_hard_target(&app, Some(&window.title)).is_ok()
                        && super::execution::shows_target(&TargetMeta {
                            process_name: Some(app.display_name.clone()),
                            window_title: Some(window.title.clone()),
                        })
                })
                .map(|window| ApplicationWindowChoice {
                    window_id: window.id,
                    title: window.title.clone(),
                    focused: window.focused,
                })
                .collect();
            RunningApplication { app, windows }
        })
        .collect())
}

/// The application to look at, started first only if the access rules admit it
/// by the name it was asked for. Once it runs, it is judged like any other.
fn resolve_admitted_application(
    backend: &dyn AutomationBackend,
    locator: &AppLocator,
    allow_launch: bool,
) -> Result<super::session::ResolvedApplication> {
    match backend.resolve_application(locator, false) {
        Err(AutomationError::ElementNotFound) if allow_launch => {}
        resolved => return resolved,
    }
    let process_name = match locator {
        AppLocator::DisplayName { display_name } => Some(display_name.clone()),
        // Windows names a process with its extension, macOS a bundle without.
        AppLocator::Path { path } => {
            let path = std::path::Path::new(path);
            if cfg!(target_os = "windows") {
                path.file_name()
            } else {
                path.file_stem()
            }
            .map(|name| name.to_string_lossy().into_owned())
        }
        AppLocator::BundleId { .. } => None,
    };
    super::execution::check_target(
        TargetMeta {
            process_name,
            window_title: None,
        },
        &[],
    )?;
    backend.resolve_application(locator, true)
}

/// The access rules can have changed since the observation was made.
fn check_observed(sessions: &UiSessionManager, session_id: &str) -> Result<()> {
    let Some(target) = sessions.target_of(session_id) else {
        return Ok(());
    };
    if let (Some(only), Some((process_id, window_id))) = (
        super::execution::only_window(),
        sessions.window_of(session_id),
    ) {
        only.check(process_id, window_id)?;
    }
    super::execution::check_target(target, &[])
}

/// Refuse an application or window that automation never looks at.
fn refuse_hard_target(
    app: &super::session::ResolvedApplication,
    window_title: Option<&str>,
) -> Result<()> {
    match policy::evaluate_hard_target(HardTargetFacts {
        bundle_id: app.bundle_id.as_deref(),
        process_name: Some(app.display_name.as_str()),
        window_title,
        // A URL observed from the globally focused app is not evidence about
        // this app-scoped session. Target-app URL extraction is performed by
        // the AX tree collector when it can prove ownership.
        target_url: None,
    }) {
        Decision::Allow => Ok(()),
        Decision::Deny { reason } => Err(AutomationError::PermissionDenied { reason }),
    }
}

fn logical_coordinate(value: i32, scale_factor: f64) -> i32 {
    (f64::from(value) / scale_factor).round() as i32
}

fn logical_dimension(value: u32, scale_factor: f64) -> i32 {
    (f64::from(value) / scale_factor)
        .round()
        .clamp(0.0, f64::from(i32::MAX)) as i32
}

fn unix_time_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};

    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

pub(crate) fn map_session_error(error: SessionError) -> AutomationError {
    match error {
        SessionError::TurnTokenUnknown
        | SessionError::TurnTokenConsumed
        | SessionError::TurnTokenExpired
        | SessionError::TurnBindingMismatch => AutomationError::PermissionDenied {
            reason: error.to_string(),
        },
        SessionError::CrossSessionHandle
        | SessionError::StaleRevision
        | SessionError::StaleElementNotFound
        | SessionError::StaleElementAmbiguous
        | SessionError::InvalidHandle
        | SessionError::ContinuationTokenInvalid
        | SessionError::PixelSurfaceMismatch
        | SessionError::PixelSurfaceMissing => AutomationError::StaleElement,
    }
}

fn perform_session_action_with_engine(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    request: ActionRequest,
    turn_binding: &str,
    engine: &mut super::session_engine::SessionEngine,
) -> Result<ActionResult> {
    let started = Instant::now();
    // Both engines would have to read this pair as something it does not say.
    // Refused before the turn token is spent, so the caller can ask again.
    if matches!(request.strategy, ActionStrategy::Semantic)
        && matches!(request.target, ActionTarget::Pixel { .. })
        && !matches!(request.action, UiAction::Focus)
    {
        return Err(AutomationError::PermissionDenied {
            reason: "a semantic action needs an element target; use the pixel or auto strategy for a point".into(),
        });
    }
    let only = super::execution::only_window();
    if only.is_some() {
        super::execution::OnlyWindow::check_input(&request.action)?;
    }
    let prepared = sessions
        .prepare_action(&request, turn_binding)
        .map_err(map_session_error)?;
    if let Some(only) = only {
        only.check(
            prepared.state.app.process_id,
            prepared.state.surface.window_id,
        )?;
    }
    let before_revision = prepared.state.revision;
    if let Decision::Deny { reason } = policy::evaluate_hard_target(HardTargetFacts {
        bundle_id: prepared.state.app.bundle_id.as_deref(),
        process_name: Some(prepared.state.app.display_name.as_str()),
        window_title: prepared
            .state
            .tree
            .nodes
            .first()
            .and_then(|node| node.element.window_title.as_deref()),
        // Native validation obtains URL facts from the resolved target, never
        // an unrelated globally focused application.
        target_url: None,
    }) {
        let mut evidence = vec![ActionEvidence {
            kind: "policy".into(),
            message: reason.clone(),
            revision: Some(before_revision),
        }];
        append_refetch_evidence(&prepared, &mut evidence);
        return Ok(ActionResult {
            delivery: Some(ActionDelivery {
                engine: if engine.uses_candidate() {
                    DeliveryEngine::AgentDesktop
                } else {
                    DeliveryEngine::Native
                },
                disposition: DeliveryDisposition::NotDelivered,
                mechanism: None,
                verification_scope: None,
                replay_allowed: false,
            }),
            status: ActionStatus::Refused,
            method: None,
            before_revision,
            after_revision: None,
            evidence,
            policy_decision: ActionPolicyDecision {
                allowed: false,
                reason: Some(reason),
            },
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    super::execution::check_target(
        super::session::target_meta(
            &prepared.state.app,
            prepared.state.tree.nodes.first().map(|node| &node.element),
        ),
        &super::session::action_points(
            &prepared.state.surface,
            &request,
            prepared.element.as_ref(),
        )
        .map_err(map_session_error)?,
    )?;

    if engine.uses_candidate() {
        return perform_candidate_action(backend, engine, prepared, &request, started);
    }
    let front_before = front_window(backend, &prepared);
    let delivery = deliver_action(backend, &prepared, &request);
    let (method, delivery_error) = match delivery {
        Ok(method) => (Some(method), None),
        Err(error) => (None, Some(error)),
    };
    if let Some(error) = delivery_error {
        let mut evidence = vec![ActionEvidence {
            kind: "deliveryError".into(),
            message: error.error.to_string(),
            revision: Some(before_revision),
        }];
        append_refetch_evidence(&prepared, &mut evidence);
        return Ok(ActionResult {
            delivery: Some(ActionDelivery {
                engine: DeliveryEngine::Native,
                disposition: if error.may_have_delivered {
                    DeliveryDisposition::Uncertain
                } else {
                    DeliveryDisposition::NotDelivered
                },
                mechanism: None,
                verification_scope: None,
                replay_allowed: false,
            }),
            status: if error.may_have_delivered {
                ActionStatus::Unknown
            } else if matches!(error.error, AutomationError::PermissionDenied { .. }) {
                ActionStatus::Refused
            } else {
                ActionStatus::NotDelivered
            },
            method: None,
            before_revision,
            after_revision: None,
            evidence,
            policy_decision: ActionPolicyDecision {
                allowed: true,
                reason: None,
            },
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    // One observation advances the revision. Waiting for unrelated animations to
    // settle would block every subsequent request on this native worker.
    let verification = observe_after_action(backend, sessions, &prepared);
    let (after_revision, mut evidence) = match verification {
        Ok(after) => {
            let (kind, message) = match after.changed {
                Some(true) => (
                    "treeChanged",
                    "observed application state once after dispatch",
                ),
                Some(false) => (
                    "treeUnchanged",
                    "observed application state once after dispatch",
                ),
                None => (
                    "treeNotCompared",
                    "the window could not be read far enough after dispatch to compare it",
                ),
            };
            (
                Some(after.revision),
                vec![
                    ActionEvidence {
                        kind: "backendAccepted".into(),
                        message: "the native backend accepted the action".into(),
                        revision: Some(before_revision),
                    },
                    ActionEvidence {
                        kind: kind.into(),
                        message: message.into(),
                        revision: Some(after.revision),
                    },
                ],
            )
        }
        Err(error) => (
            None,
            vec![ActionEvidence {
                kind: "verificationError".into(),
                message: error.to_string(),
                revision: None,
            }],
        ),
    };
    let front_after = front_window(backend, &prepared);
    if front_after.is_some()
        && front_after != front_before
        && front_after != prepared.state.surface.window_id
    {
        evidence.push(ActionEvidence {
            kind: "windowChanged".into(),
            message: "another window of the application came to the front; observe again to see it"
                .into(),
            revision: Some(before_revision),
        });
    }
    evidence.push(ActionEvidence {
        kind: "strategy".into(),
        message: format!("{:?}", request.strategy).to_ascii_lowercase(),
        revision: Some(before_revision),
    });
    append_refetch_evidence(&prepared, &mut evidence);
    Ok(ActionResult {
        delivery: Some(ActionDelivery {
            engine: DeliveryEngine::Native,
            disposition: DeliveryDisposition::Unverified,
            mechanism: method,
            verification_scope: None,
            replay_allowed: false,
        }),
        // A tree change establishes observation, not the action's effect.
        status: ActionStatus::Unknown,
        method,
        before_revision,
        after_revision,
        evidence,
        policy_decision: ActionPolicyDecision {
            allowed: true,
            reason: None,
        },
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn front_window(backend: &dyn AutomationBackend, prepared: &PreparedAction) -> Option<u64> {
    backend
        .front_window(prepared.state.app.process_id)
        .ok()
        .map(|front| front.id)
}

/// Read the window the action was sent to once more, as deep as it was read for
/// the caller.
fn observe_after_action(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    prepared: &PreparedAction,
) -> Result<AfterAction> {
    let before = &prepared.state;
    let root = action_target_context(prepared)?.root;
    let tree = backend.read_post_action_tree(
        &before.app,
        &root.element_ref,
        TreeOpts {
            max_depth: prepared.max_depth,
            cache_props: None,
        },
    )?;
    Ok(sessions.record_after_action(CapturedUiState {
        session_id: before.session_id.clone(),
        turn_binding: prepared.turn_binding.clone(),
        app: before.app.clone(),
        input_focus: None,
        surface: before.surface.clone(),
        // The post-action revision carries no frame, so there is nothing for
        // `zoom` to crop until the caller re-reads.
        screenshot: None,
        zoom_source: None,
        roots: tree.roots,
        cut: tree.cut,
        max_depth: prepared.max_depth,
        captured_at: unix_time_millis(),
        // Nobody is shown these nodes. Every one that was read is compared.
        max_nodes: 1,
        projection: before.projection,
    }))
}

fn append_refetch_evidence(prepared: &PreparedAction, evidence: &mut Vec<ActionEvidence>) {
    if let Some(from_revision) = prepared.refetched_from_revision {
        evidence.push(ActionEvidence {
            kind: "staleHandleRefetched".into(),
            message: format!(
                "uniquely refetched structural fingerprint from revision {from_revision}"
            ),
            revision: Some(prepared.state.revision),
        });
    }
}

const BACKGROUND_TARGET_ACTIVATED: &str = "backgroundTargetActivated";

/// Who has the keyboard, and which window of the target process is in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Foreground {
    process_id: u32,
    target_window: u64,
}

fn foreground(backend: &dyn AutomationBackend, target_pid: u32) -> Result<Foreground> {
    Ok(Foreground {
        process_id: backend.foreground_process()?,
        target_window: backend.front_window(target_pid)?.id,
    })
}

/// Why a background action cannot be trusted to have stayed in the background.
fn activation(
    before: Foreground,
    after: Option<Foreground>,
    target_pid: u32,
    window: Option<u64>,
) -> Option<&'static str> {
    let Some(after) = after else {
        return Some("foregroundUnreadable");
    };
    let raised = before.target_window != after.target_window && window == Some(after.target_window);
    (after.process_id == target_pid && (before.process_id != target_pid || raised))
        .then_some(BACKGROUND_TARGET_ACTIVATED)
}

fn perform_candidate_action(
    backend: &dyn AutomationBackend,
    engine: &mut super::session_engine::SessionEngine,
    prepared: PreparedAction,
    request: &ActionRequest,
    started: Instant,
) -> Result<ActionResult> {
    use super::agent_desktop::Delivery;
    let before_revision = prepared.state.revision;
    let target_pid = prepared.state.app.process_id;
    if !super::execution::current()?.is_run_bound() {
        return Err(AutomationError::PermissionDenied {
            reason: "a Host-owned run is required for every candidate session action".into(),
        });
    }
    if prepared.refetched_from_revision.is_some() {
        return Err(AutomationError::StaleElement);
    }
    if matches!(request.action, UiAction::Focus)
        && !matches!(request.target, ActionTarget::Pixel { .. })
        && prepared
            .element
            .as_ref()
            .and_then(|element| element.control_type.as_deref())
            != Some("window")
    {
        return Err(AutomationError::PermissionDenied { reason: "agent-desktop controls cannot be translated into Native focus targets; focus the observed window and observe again".into() });
    }
    let explicit_native = matches!(request.target, ActionTarget::Pixel { .. })
        || matches!(request.action, UiAction::Focus);
    let (delivery, reason, method) = if explicit_native {
        let native = engine.native_prepared(prepared, &request.target)?;
        super::execution::checkpoint()?;
        let result = if matches!(request.action, UiAction::Focus) {
            deliver_action(backend, &native, request)
        } else {
            deliver_synthetic(backend, &native, request)
        };
        match result {
            Ok(method) => (Delivery::Unverified, None, Some(method)),
            Err(error) => (
                if error.may_have_delivered {
                    Delivery::Uncertain
                } else {
                    Delivery::NotDelivered
                },
                Some("nativeDeliveryFailed"),
                None,
            ),
        }
    } else {
        if matches!(request.strategy, ActionStrategy::Pixel) {
            return Err(AutomationError::PermissionDenied {
                reason: "agent-desktop element refs cannot become Native pixel targets".into(),
            });
        }
        backend.validate_action_target(
            &engine.native_target(&prepared, &request.target)?,
            TargetActionKind::Semantic,
        )?;
        let window = prepared.state.surface.window_id;
        let before = foreground(backend, target_pid)?;
        super::execution::checkpoint()?;
        let (delivery, reason) = engine.perform(&prepared, &request.action);
        match activation(
            before,
            foreground(backend, target_pid).ok(),
            target_pid,
            window,
        ) {
            None => (delivery, reason, Some(ActionMethod::Ax)),
            Some(reason) => {
                if reason == BACKGROUND_TARGET_ACTIVATED {
                    super::execution::current()?.quarantine();
                }
                (Delivery::Uncertain, Some(reason), Some(ActionMethod::Ax))
            }
        }
    };
    let method = if delivery == Delivery::NotDelivered {
        None
    } else {
        method
    };
    Ok(ActionResult {
        delivery: Some(super::session::ActionDelivery {
            engine: if explicit_native {
                DeliveryEngine::Native
            } else {
                DeliveryEngine::AgentDesktop
            },
            disposition: delivery,
            mechanism: method,
            verification_scope: (delivery == Delivery::Verified).then(|| "elementState".into()),
            replay_allowed: false,
        }),
        status: match delivery {
            Delivery::Verified => ActionStatus::Delivered,
            Delivery::NotDelivered => ActionStatus::NotDelivered,
            _ => ActionStatus::Unknown,
        },
        method,
        before_revision,
        after_revision: None,
        evidence: vec![ActionEvidence {
            kind: "sessionEngineDelivery".into(),
            message: format!(
                "engine={};delivery={delivery:?};reason={};observeAgain=true",
                if explicit_native {
                    "native"
                } else {
                    "agentDesktop"
                },
                reason.unwrap_or("none")
            ),
            revision: Some(before_revision),
        }],
        policy_decision: ActionPolicyDecision {
            allowed: true,
            reason: None,
        },
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn deliver_action(
    backend: &dyn AutomationBackend,
    prepared: &PreparedAction,
    request: &ActionRequest,
) -> std::result::Result<ActionMethod, NativeDeliveryError> {
    super::execution::checkpoint()?;
    if matches!(request.action, UiAction::Focus) {
        let target = action_target_context(prepared)?;
        backend.validate_action_target(&target, TargetActionKind::Focus)?;
        backend.focus_action_target(&target)?;
        return Ok(ActionMethod::Ax);
    }
    match request.strategy {
        ActionStrategy::Semantic => {
            deliver_semantic(backend, prepared, &request.action)?;
            Ok(ActionMethod::Ax)
        }
        ActionStrategy::Pixel => deliver_synthetic(backend, prepared, request),
        ActionStrategy::Auto => match deliver_semantic(backend, prepared, &request.action) {
            Ok(()) => Ok(ActionMethod::Ax),
            Err(NativeDeliveryError {
                error: AutomationError::UnsupportedPlatform,
                may_have_delivered: false,
            }) if pixel_fallback_is_fresh(prepared) => {
                deliver_synthetic(backend, prepared, request)
            }
            Err(error) => Err(error),
        },
    }
}

fn action_target_context(prepared: &PreparedAction) -> Result<ActionTargetContext<'_>> {
    Ok(ActionTargetContext {
        app: &prepared.state.app,
        surface: &prepared.state.surface,
        root: &prepared
            .state
            .tree
            .nodes
            .first()
            .ok_or(AutomationError::StaleElement)?
            .element,
        element: prepared.element.as_ref(),
        input_focus: prepared.input_focus.as_ref(),
        point: prepared.point.or_else(|| {
            prepared
                .element
                .as_ref()
                .and_then(|e| e.bounding_rect)
                .map(tree_shape::rect_center)
        }),
    })
}

fn deliver_semantic(
    backend: &dyn AutomationBackend,
    prepared: &PreparedAction,
    action: &UiAction,
) -> NativeDelivery {
    // Settled before the control is asked anything.
    let operation = match action {
        UiAction::Click { .. } | UiAction::Scroll { .. } => None,
        UiAction::SetValue { value } => Some(SemanticAction::SetValue(value)),
        UiAction::SelectText { start, end } if start > end => {
            return Err(AutomationError::BackendError {
                message: "selection start must not exceed end".into(),
            }
            .into());
        }
        UiAction::SelectText { start, end } => Some(SemanticAction::SelectText {
            start: *start,
            end: *end,
        }),
        UiAction::SecondaryAction { name } => Some(secondary_action(name)?),
        UiAction::Focus
        | UiAction::TypeText { .. }
        | UiAction::PressKey { .. }
        | UiAction::Drag { .. } => return Err(AutomationError::UnsupportedPlatform.into()),
    };
    let element = &prepared
        .element
        .as_ref()
        .ok_or(AutomationError::UnsupportedPlatform)?
        .element_ref;
    backend.validate_action_target(
        &action_target_context(prepared)?,
        TargetActionKind::Semantic,
    )?;
    match (operation, action) {
        (Some(operation), _) => backend.semantic_action(element, &operation),
        (None, UiAction::Click { button, count }) => {
            backend.semantic_click(element, *button, *count)
        }
        (None, UiAction::Scroll { opts }) => backend.semantic_scroll(element, *opts),
        (None, _) => Err(AutomationError::UnsupportedPlatform.into()),
    }
}

fn deliver_synthetic(
    backend: &dyn AutomationBackend,
    prepared: &PreparedAction,
    request: &ActionRequest,
) -> std::result::Result<ActionMethod, NativeDeliveryError> {
    let kind = if matches!(
        request.action,
        UiAction::TypeText { .. } | UiAction::PressKey { .. }
    ) {
        TargetActionKind::Keyboard
    } else {
        TargetActionKind::Pointer
    };
    backend.validate_action_target(&action_target_context(prepared)?, kind)?;
    let mut action = request.action.clone();
    if let UiAction::Drag { to, .. } = &mut action {
        if prepared.pixel_surface {
            *to = super::session::pixel_to_global_point(&prepared.state.surface, *to)
                .map_err(map_session_error)?;
        }
    }
    backend.deliver_synthetic(&action_target_context(prepared)?, &action)?;
    Ok(ActionMethod::Synthetic)
}

fn secondary_action(name: &str) -> Result<SemanticAction<'static>> {
    match name {
        "invoke" => Ok(SemanticAction::Invoke),
        "toggle" => Ok(SemanticAction::Toggle),
        "selectionItem" => Ok(SemanticAction::Select),
        "expandCollapse" => Ok(SemanticAction::ExpandCollapse),
        "scrollItem" => Ok(SemanticAction::ScrollIntoView),
        _ => Err(AutomationError::PermissionDenied {
            reason: format!("secondary action {name:?} was not exposed by the contract"),
        }),
    }
}

fn pixel_fallback_is_fresh(prepared: &PreparedAction) -> bool {
    prepared
        .state
        .screenshot
        .as_ref()
        .is_some_and(|screenshot| {
            screenshot.width == prepared.state.surface.pixel_width
                && screenshot.height == prepared.state.surface.pixel_height
                && unix_time_millis().saturating_sub(prepared.state.captured_at) <= 30_000
        })
}

/// Helper: send a request and await the reply, mapping channel errors.
async fn round_trip<R, F>(handle: &AutomationHandle, build: F) -> Result<R>
where
    F: FnOnce(oneshot::Sender<Result<R>>) -> Request,
{
    round_trip_admitted(handle, handle.execution.capture()?, build).await
}

/// [`round_trip`] for a read the selection toolbar makes for the user, which
/// has to work while Computer Use is off. See `ExecutionControl::admit_observer`.
async fn observe<R, F>(handle: &AutomationHandle, build: F) -> Result<R>
where
    F: FnOnce(oneshot::Sender<Result<R>>) -> Request,
{
    round_trip_admitted(handle, handle.execution.admit_observer()?, build).await
}

async fn round_trip_admitted<R, F>(
    handle: &AutomationHandle,
    admission: super::execution::Admission,
    build: F,
) -> Result<R>
where
    F: FnOnce(oneshot::Sender<Result<R>>) -> Request,
{
    let (reply_tx, reply_rx) = oneshot::channel();
    let slot = handle
        .tx
        .try_reserve()
        .map_err(|_| AutomationError::PermissionDenied {
            reason: "automation worker is unavailable or its queue is full".into(),
        })?;
    admission.check()?;
    let queued = admission.reserve_queue()?;
    let request = build(reply_tx);
    if admission.is_read_only() && request.is_mutation() {
        return Err(AutomationError::PermissionDenied {
            reason: "a read-only observer cannot deliver input".into(),
        });
    }
    // A subscription id is not an observation. Withholding it after a stop
    // would leave a native handler installed that nobody can release.
    let returns_observation =
        !request.is_mutation() && !matches!(request, Request::SubscribeEvents { .. });
    slot.send(Request::Scoped {
        _queued: queued,
        admission: admission.clone(),
        request: Box::new(request),
    });
    let result = reply_rx.await.map_err(|_| AutomationError::Internal {
        message: "automation worker dropped reply channel".into(),
    })?;
    if returns_observation {
        admission.check()?;
    }
    result
}

fn strict_wait_failure(error: AutomationError) -> Result<&'static str> {
    // Preserve the same retry signal as a fresh read. A temporary loss of
    // visibility invalidates the observation but keeps the selected root.
    #[cfg(target_os = "macos")]
    if super::platform::ax::background::is_temporary(&error) {
        return Err(error);
    }
    match error {
        AutomationError::StaleElement => Ok("windowInvalidated"),
        AutomationError::PermissionDenied { .. } => Ok("permissionDenied"),
        _ => Ok("inconclusive"),
    }
}

impl AutomationHandle {
    pub(crate) async fn window_preflight(&self, req: &WindowRequest) -> Result<WindowFacts> {
        let result = round_trip(self, |reply| Request::Strict {
            req: Box::new(req.clone()),
            approved: None,
            probe: None,
            reply,
        })
        .await?;
        match result {
            Reply::Facts(f) => Ok(f),
            _ => Err(denied()),
        }
    }

    pub(crate) fn cancel_window_wait(&self, scope: &WindowScope, reference: &str, id: &str) {
        self.waits.cancel(scope, reference, id)
    }

    pub(crate) async fn window(
        &self,
        req: WindowRequest,
        facts: Option<WindowFacts>,
    ) -> Result<serde_json::Value> {
        if let StrictWindowOp::Unbind { window_ref } = &req.op {
            self.waits.release(&req.scope, Some(window_ref));
            // Cleanup must remain available while admissions are stopped.
            let (reply, released) = oneshot::channel();
            self.tx
                .send(Request::ReleaseWindow {
                    scope: req.scope,
                    reference: window_ref.clone(),
                    reply,
                })
                .await
                .map_err(|_| denied())?;
            released.await.map_err(|_| denied())?;
            return Ok(serde_json::Value::Null);
        }
        let facts = facts.ok_or_else(denied)?;
        let admission = self.execution.capture()?;
        let ticket = match &req.op {
            StrictWindowOp::Wait {
                window_ref,
                wait_id,
                timeout_ms,
                ..
            } => Some(
                self.waits
                    .start(&req.scope, window_ref, wait_id, *timeout_ms)?,
            ),
            StrictWindowOp::Read {
                window_ref,
                operation_id: Some(operation_id),
                ..
            }
            | StrictWindowOp::Act {
                window_ref,
                operation_id,
                ..
            } => Some(
                self.waits
                    .start(&req.scope, window_ref, operation_id, 30000)?,
            ),
            StrictWindowOp::Bind { .. } => {
                self.waits.release(&req.scope, None);
                None
            }
            _ => None,
        };
        let waiting = matches!(req.op, StrictWindowOp::Wait { .. });
        let start = Instant::now();
        let terminal = |status: &str| json!({"status":status,"verified":false,"elapsedMs":start.elapsed().as_millis()});
        loop {
            let probe = ticket.as_ref().map(|t| t.probe.clone());
            if let Some(p) = probe.as_ref().filter(|_| waiting) {
                if p.cancelled() || admission.check().is_err() {
                    return Ok(terminal("cancelled"));
                }
                if p.expired() {
                    return Ok(terminal("timedOut"));
                }
            }
            let result = admission
                .scope(round_trip(self, |reply| Request::Strict {
                    req: Box::new(req.clone()),
                    approved: Some(Box::new(facts.clone())),
                    probe: probe.clone(),
                    reply,
                }))
                .await;
            match result {
                Ok(Reply::Complete(mut value)) => {
                    if waiting {
                        value["elapsedMs"] = json!(start.elapsed().as_millis());
                    }
                    return Ok(value);
                }
                Ok(Reply::Pending) if waiting => probe.ok_or_else(denied)?.pause().await,
                Err(error) if waiting => {
                    let p = probe.ok_or_else(denied)?;
                    return Ok(terminal(if p.cancelled() || admission.check().is_err() {
                        "cancelled"
                    } else if p.expired() {
                        "timedOut"
                    } else {
                        strict_wait_failure(error)?
                    }));
                }
                Err(error) => return Err(error),
                _ => return Err(denied()),
            }
        }
    }

    pub fn session_engine(&self) -> Arc<super::session_engine::EngineHost> {
        self.engine.clone()
    }
    pub fn execution_control(&self) -> super::execution::ExecutionControl {
        self.execution.clone()
    }
    pub async fn capabilities(&self) -> Result<Capabilities> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(Request::Capabilities { reply: reply_tx })
            .await
            .map_err(|_| AutomationError::Internal {
                message: "automation worker channel closed".into(),
            })?;
        reply_rx.await.map_err(|_| AutomationError::Internal {
            message: "automation worker dropped reply channel".into(),
        })
    }

    pub async fn get_focus(&self) -> Result<ElementInfo> {
        round_trip(self, |reply| Request::GetFocus { reply }).await
    }

    pub async fn list_apps(&self) -> Result<Vec<RunningApplication>> {
        round_trip(self, |reply| Request::ListApps { reply }).await
    }

    pub async fn read_tree(
        &self,
        root: Option<ElementRef>,
        opts: TreeOpts,
    ) -> Result<Vec<ElementInfo>> {
        round_trip(self, |reply| Request::ReadTree { root, opts, reply }).await
    }

    pub async fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        round_trip(self, |reply| Request::Screenshot { opts, reply }).await
    }

    /// ADR-0194 — remember which window the chat copilot is asked about.
    pub async fn pin_chat_copilot_window(
        &self,
        redact_credential_windows: bool,
    ) -> Result<ChatCopilotTarget> {
        round_trip(self, |reply| Request::PinChatCopilotWindow {
            redact_credential_windows,
            reply,
        })
        .await
    }

    /// ADR-0194 — capture the pinned target's window for the chat copilot.
    pub async fn capture_chat_copilot_window(
        &self,
        target: ChatCopilotTarget,
    ) -> Result<FrontmostWindowCapture> {
        round_trip(self, |reply| Request::CaptureChatCopilotWindow {
            target,
            reply,
        })
        .await
    }

    pub async fn subscribe_events(&self, filter: EventFilter) -> Result<SubscriptionId> {
        round_trip(self, |reply| Request::SubscribeEvents { filter, reply }).await
    }

    pub async fn unsubscribe(&self, sub: SubscriptionId) -> Result<()> {
        round_trip(self, |reply| Request::Unsubscribe { sub, reply }).await
    }

    pub async fn cursor_position(&self) -> Result<Point> {
        round_trip(self, |reply| Request::CursorPosition { reply }).await
    }

    pub async fn pick_at_point(&self, point: Point) -> Result<ElementInfo> {
        round_trip(self, |reply| Request::PickAtPoint { point, reply }).await
    }

    /// The text selected right now in the focused control. Only the selection
    /// toolbar asks, on a gesture or chord of the user's, so this does not
    /// depend on Computer Use being enabled.
    pub async fn read_text_selection(&self) -> Result<Option<TextSelectionSnapshot>> {
        observe(self, |reply| Request::ReadTextSelection { reply }).await
    }

    /// Who has focus, and may we read from it — without reading anything.
    /// Callers use this to skip a selection read entirely for blocked apps.
    pub async fn selection_preflight(
        &self,
    ) -> Result<crate::automation::backend::SelectionPreflight> {
        observe(self, |reply| Request::SelectionPreflight { reply }).await
    }

    /// Where the pointer is, for anchoring the selection toolbar.
    pub async fn observed_cursor_position(&self) -> Result<Point> {
        observe(self, |reply| Request::CursorPosition { reply }).await
    }

    /// Ask the backend to publish selection and focus changes on
    /// [`super::selection_events`].
    pub async fn subscribe_selection_events(&self) -> Result<SelectionEventSubscription> {
        let filter = EventFilter {
            kinds: Some(vec![
                EventKind::TextSelectionChanged,
                EventKind::FocusChanged,
            ]),
            scope: None,
        };
        let id = observe(self, |reply| Request::SubscribeEvents { filter, reply }).await?;
        Ok(SelectionEventSubscription {
            id,
            backend_generation: self.backend_generation.load(Ordering::SeqCst),
        })
    }

    /// Whether the backend that accepted this subscription is still running.
    pub fn selection_events_live(&self, subscription: &SelectionEventSubscription) -> bool {
        !self.tx.is_closed()
            && subscription.backend_generation == self.backend_generation.load(Ordering::SeqCst)
    }

    /// Give a selection subscription back. Cleanup, so no admission applies and
    /// the caller does not wait for a worker that may be busy: the request keeps
    /// its place in the queue and nothing depends on the answer.
    pub fn release_selection_events(&self, subscription: SelectionEventSubscription) {
        if !self.selection_events_live(&subscription) {
            return;
        }
        let (reply, _) = oneshot::channel();
        let request = Request::Unsubscribe {
            sub: subscription.id,
            reply,
        };
        if let Err(tokio::sync::mpsc::error::TrySendError::Full(request)) =
            self.tx.try_send(request)
        {
            let sender = self.tx.clone();
            tokio::spawn(async move {
                let _ = sender.send(request).await;
            });
        }
    }

    pub async fn get_app_state(
        &self,
        session_id: String,
        turn_binding: String,
        locator: AppLocator,
        options: GetAppStateOptions,
        redact_credential_windows: bool,
        scaling: ScreenshotScalingSettings,
    ) -> Result<UiStateRevision> {
        round_trip(self, |reply| Request::GetAppState {
            request: AppStateRequest {
                session_id,
                turn_binding,
                locator,
                options,
                redact_credential_windows,
                scaling,
            },
            reply,
        })
        .await
    }

    pub async fn query_elements(
        &self,
        session_id: String,
        lineage_id: String,
        revision: u64,
        locator: Locator,
        limit: usize,
    ) -> Result<Vec<UiTreeNode>> {
        round_trip(self, |reply| Request::QueryElements {
            session_id,
            lineage_id,
            revision,
            locator,
            limit,
            reply,
        })
        .await
    }

    pub async fn zoom_region(
        &self,
        session_id: String,
        lineage_id: String,
        revision: u64,
        region: Rect,
    ) -> Result<ZoomedRegion> {
        round_trip(self, |reply| Request::ZoomRegion {
            session_id,
            lineage_id,
            revision,
            region,
            reply,
        })
        .await
    }

    pub async fn expand_element(
        &self,
        handle: ElementHandle,
        continuation_token: Option<String>,
        limit: usize,
    ) -> Result<ExpandedElements> {
        round_trip(self, |reply| Request::ExpandElement {
            handle,
            continuation_token,
            limit,
            reply,
        })
        .await
    }

    /// Describe the target of an action without preparing or consuming it.
    pub(crate) async fn preview_action(
        &self,
        request: ActionRequest,
    ) -> Result<super::session::ActionPreview> {
        round_trip(self, |reply| Request::PreviewAction { request, reply }).await
    }

    pub async fn perform_action(
        &self,
        request: ActionRequest,
        turn_binding: String,
    ) -> Result<ActionResult> {
        round_trip(self, |reply| Request::PerformAction {
            request,
            turn_binding,
            reply,
        })
        .await
    }

    /// Best-effort shutdown — the worker drains in-flight requests and then
    /// exits. The handle's Drop joins the thread.
    pub async fn shutdown(&self) {
        self.execution.revoke_all();
        let _ = self.tx.send(Request::Shutdown).await;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::automation::permission::{
        AutomationSettings, PermissionGate, Surface, Tier, Whitelist,
    };
    use crate::automation::record::scope::WindowSnapshot;

    #[cfg(target_os = "macos")]
    #[test]
    fn strict_wait_preserves_temporary_loss_without_masking_permission_denial() {
        let temporary = AutomationError::PermissionDenied {
            reason: "Strict window temporarily unavailable".into(),
        };
        let error = strict_wait_failure(temporary).unwrap_err();
        assert!(crate::automation::platform::ax::background::is_temporary(
            &error
        ));
        assert_eq!(strict_wait_failure(denied()).unwrap(), "permissionDenied");
        assert_eq!(
            strict_wait_failure(AutomationError::StaleElement).unwrap(),
            "windowInvalidated"
        );
    }

    #[test]
    fn action_diff_ignores_rotating_native_bindings_but_detects_focus_and_geometry() {
        let backend = StateFixtureBackend::default();
        let original = backend.get_focus().unwrap();
        let changed = |current| {
            let mut sessions = UiSessionManager::default();
            sessions
                .record_state(CapturedUiState::fixture(original.clone()))
                .unwrap();
            let diff = sessions
                .record_state(CapturedUiState::fixture(current))
                .unwrap()
                .diff
                .unwrap();
            !diff.added.is_empty() || !diff.updated.is_empty() || !diff.removed.is_empty()
        };
        let mut current = original.clone();
        current.element_ref = ElementRef("new-native-capture".into());
        assert!(!changed(current.clone()));
        current.is_focused = false;
        assert!(changed(current.clone()));
        current.is_focused = original.is_focused;
        current.bounding_rect.as_mut().unwrap().x += 1;
        assert!(changed(current));
    }
    use crate::automation::backend::StubBackend;
    use crate::automation::session::{
        ActionRequest, ActionStatus, ActionStrategy, ActionTarget, AppLocator, GetAppStateOptions,
        UiAction,
    };

    #[tokio::test]
    async fn worker_round_trip_with_stub_backend() {
        let h = Worker::spawn(|| {
            Box::new(StubBackend {
                platform: Platform::Unsupported,
            })
        });
        let caps = h.capabilities().await.unwrap();
        assert_eq!(caps.platform, Platform::Unsupported);
        // Stub returns UnsupportedPlatform for everything else.
        let err = h.get_focus().await.unwrap_err();
        assert!(matches!(err, AutomationError::UnsupportedPlatform));
        let err = h.read_text_selection().await.unwrap_err();
        assert!(matches!(err, AutomationError::UnsupportedPlatform));
        h.shutdown().await;
    }

    #[tokio::test]
    async fn worker_serializes_calls_through_one_thread() {
        let h = Worker::spawn(|| {
            Box::new(StubBackend {
                platform: Platform::Unsupported,
            })
        });
        let mut handles = vec![];
        for _ in 0..16 {
            let h2 = h.clone();
            handles.push(tokio::spawn(async move { h2.capabilities().await }));
        }
        for j in handles {
            let caps = j.await.unwrap().unwrap();
            assert_eq!(caps.platform, Platform::Unsupported);
        }
        h.shutdown().await;
    }

    /// What a [`SelectionBackend`] was asked to do.
    #[derive(Default)]
    struct SelectionLog {
        subscribed: Vec<u64>,
        released: Vec<u64>,
        reads: usize,
        acted: usize,
        /// Held by a read until the test lets it go.
        gate: Option<std::sync::mpsc::Receiver<()>>,
    }

    struct SelectionBackend(Arc<parking_lot::Mutex<SelectionLog>>);

    impl AutomationBackend for SelectionBackend {
        fn capabilities(&self) -> Capabilities {
            StubBackend {
                platform: Platform::Unsupported,
            }
            .capabilities()
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            panic!("replace this backend");
        }
        fn deliver_synthetic(
            &self,
            _target: &ActionTargetContext<'_>,
            _action: &UiAction,
        ) -> NativeDelivery {
            self.0.lock().acted += 1;
            Ok(())
        }
        fn subscribe_events(&self, _f: EventFilter) -> Result<SubscriptionId> {
            let mut log = self.0.lock();
            let id = log.subscribed.len() as u64 + 1;
            log.subscribed.push(id);
            Ok(SubscriptionId(id))
        }
        fn unsubscribe(&self, s: SubscriptionId) -> Result<()> {
            self.0.lock().released.push(s.0);
            Ok(())
        }
        fn cursor_position(&self) -> Result<Point> {
            Ok(Point { x: 3, y: 4 })
        }
        fn read_text_selection(&self) -> Result<Option<TextSelectionSnapshot>> {
            let gate = {
                let mut log = self.0.lock();
                log.reads += 1;
                log.gate.take()
            };
            if let Some(gate) = gate {
                let _ = gate.recv();
            }
            Ok(None)
        }
        fn selection_preflight(&self) -> Result<super::super::backend::SelectionPreflight> {
            Ok(Default::default())
        }
    }

    fn selection_worker(
        enabled: bool,
    ) -> (AutomationHandle, Arc<parking_lot::Mutex<SelectionLog>>) {
        let log = Arc::new(parking_lot::Mutex::new(SelectionLog::default()));
        let backend_log = log.clone();
        let handle = Worker::spawn_with_resources(None, None, enabled, move || {
            Box::new(SelectionBackend(backend_log.clone()))
        });
        (handle, log)
    }

    /// Computer Use is off by default. The selection toolbar is a separate
    /// feature with its own switch, so everything it reads has to work anyway,
    /// while the same worker keeps refusing everything else.
    #[tokio::test]
    async fn the_selection_toolbar_reads_while_computer_use_is_off() {
        let (h, log) = selection_worker(false);
        h.selection_preflight().await.unwrap();
        assert!(h.read_text_selection().await.unwrap().is_none());
        assert_eq!(h.observed_cursor_position().await.unwrap().x, 3);
        let subscription = h.subscribe_selection_events().await.unwrap();
        assert!(h.selection_events_live(&subscription));

        assert!(h.cursor_position().await.is_err());
        assert!(h.subscribe_events(EventFilter::default()).await.is_err());
        // Even a request carrying the observer's own admission cannot type.
        let point = super::super::session::PixelTarget {
            session_id: "s".into(),
            lineage_id: "l".into(),
            revision: 1,
            point: Point { x: 1, y: 1 },
            screenshot_width: 10,
            screenshot_height: 10,
        };
        let request = ActionRequest {
            turn_token: "t".into(),
            target: ActionTarget::Pixel { target: point },
            action: UiAction::TypeText { text: "x".into() },
            strategy: ActionStrategy::Auto,
        };
        assert!(h.perform_action(request.clone(), "t".into()).await.is_err());
        let typed = observe(&h, |reply| Request::PerformAction {
            request,
            turn_binding: "t".into(),
            reply,
        })
        .await;
        assert!(
            matches!(&typed, Err(AutomationError::PermissionDenied { reason })
                if reason.contains("read-only observer")),
            "{typed:?}"
        );

        // Release needs no admission either, and is done once it is queued.
        h.release_selection_events(subscription);
        h.capabilities().await.unwrap();
        let log = log.lock();
        assert_eq!((log.acted, log.subscribed.len()), (0, 1));
        assert_eq!(log.released, vec![1]);
    }

    #[tokio::test]
    async fn a_replaced_backend_takes_its_selection_subscription_with_it() {
        let (h, log) = selection_worker(true);
        let subscription = h.subscribe_selection_events().await.unwrap();
        let _ = h.get_focus().await; // panics, so the worker rebuilds the backend
        h.capabilities().await.unwrap();
        assert!(!h.selection_events_live(&subscription));
        // The new backend counts from its own start: releasing the old id there
        // could take someone else's subscription away.
        h.release_selection_events(subscription);
        h.capabilities().await.unwrap();
        assert!(log.lock().released.is_empty());
        let renewed = h.subscribe_selection_events().await.unwrap();
        assert!(h.selection_events_live(&renewed));
    }

    /// One stalled application must cost one read, not one per gesture the user
    /// made while it was stalled.
    #[tokio::test]
    async fn an_abandoned_selection_read_never_reaches_the_backend() {
        let (h, log) = selection_worker(false);
        let (open, gate) = std::sync::mpsc::channel();
        log.lock().gate = Some(gate);
        let stalled = tokio::spawn({
            let h = h.clone();
            async move { h.read_text_selection().await }
        });
        while log.lock().reads == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        for _ in 0..3 {
            let abandoned = h.read_text_selection();
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(5), abandoned)
                    .await
                    .is_err()
            );
        }
        open.send(()).unwrap();
        stalled.await.unwrap().unwrap();
        h.capabilities().await.unwrap();
        assert_eq!(log.lock().reads, 1);
    }

    #[tokio::test]
    async fn a_subscription_nobody_waits_for_is_released_at_once() {
        let (h, log) = selection_worker(true);
        let (reply, receiver) = oneshot::channel();
        drop(receiver);
        h.tx.send(Request::SubscribeEvents {
            filter: EventFilter::default(),
            reply,
        })
        .await
        .unwrap();
        h.capabilities().await.unwrap();
        assert_eq!(log.lock().released, vec![1]);
    }

    struct ChatAppBackend {
        pid: u32,
        name: String,
        bundle: String,
        /// The front window of the application, with its title.
        front: parking_lot::Mutex<Option<(u64, &'static str)>>,
        captured: parking_lot::Mutex<Vec<Option<u64>>>,
    }

    impl AutomationBackend for ChatAppBackend {
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                operations: OperationCapabilities::default(),
                platform: Platform::Unsupported,
                has_uia: false,
                has_input_sim: false,
                has_screenshot: false,
                has_events: false,
                has_a11y_tree: false,
                has_window_info: true,
                linux_session: None,
                monitors: vec![],
            }
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            Ok(ElementInfo {
                element_ref: ElementRef("focused".into()),
                name: None,
                automation_id: None,
                control_type: Some("AXTextArea".into()),
                class_name: None,
                bounding_rect: Some(Rect {
                    x: 160,
                    y: 500,
                    width: 640,
                    height: 90,
                }),
                is_enabled: true,
                is_focused: true,
                process_id: Some(self.pid),
                process_name: Some(self.name.clone()),
                window_title: Some("Chat with Ann".into()),
                children: None,
            })
        }
        fn list_applications(
            &self,
        ) -> Result<Vec<crate::automation::session::ResolvedApplication>> {
            Ok(vec![crate::automation::session::ResolvedApplication {
                bundle_id: Some(self.bundle.clone()),
                path: None,
                display_name: self.name.clone(),
                process_id: self.pid,
            }])
        }
        fn screenshot_application(
            &self,
            _app: &crate::automation::session::ResolvedApplication,
            window: Option<WindowHint<'_>>,
            _opts: ScreenshotOpts,
        ) -> Result<crate::automation::backend::ApplicationScreenshot> {
            // The capture targets the pinned app, which need not be the one
            // this fake reports as focused.
            self.captured.lock().push(match window {
                Some(WindowHint::Native(id)) => Some(id),
                _ => None,
            });
            Ok(crate::automation::backend::ApplicationScreenshot {
                screenshot: tiny_png_screenshot(),
                window_id: Some(7),
                display_id: None,
                logical_bounds: Rect {
                    x: 10,
                    y: 20,
                    width: 800,
                    height: 600,
                },
                scale_factor: 2.0,
            })
        }
        fn front_window(&self, _process_id: u32) -> Result<super::super::backend::FrontWindow> {
            let (id, title) = self
                .front
                .lock()
                .ok_or(AutomationError::UnsupportedPlatform)?;
            Ok(super::super::backend::FrontWindow {
                id,
                title: Some(title.into()),
            })
        }
    }

    fn tiny_png_screenshot() -> Screenshot {
        // Redaction re-encodes a blank frame of the same size without decoding
        // the original, so placeholder bytes are enough here.
        Screenshot {
            bytes: "chat-window-pixels".into(),
            width: 4,
            height: 4,
            captured_at: 0,
            format: ImageFormat::Png,
            source_width: None,
            source_height: None,
        }
    }

    fn chat_app(pid: u32, name: &str, bundle: &str) -> ChatAppBackend {
        ChatAppBackend {
            pid,
            name: name.into(),
            bundle: bundle.into(),
            front: Default::default(),
            captured: Default::default(),
        }
    }

    fn pinned(
        backend: &ChatAppBackend,
        self_pid: u32,
        credential: bool,
    ) -> Result<ChatCopilotTarget> {
        pin_chat_copilot_window(backend, self_pid, credential)
    }

    #[test]
    fn chat_copilot_captures_the_document_that_was_in_front_when_it_was_asked() {
        let backend = chat_app(4242, "WeChat", "com.tencent.xinWeChat");
        *backend.front.lock() = Some((11, "Chat with Ann"));
        let target = pinned(&backend, 1, false).unwrap();
        // The same application shows another conversation by capture time.
        *backend.front.lock() = Some((12, "Chat with Ben"));
        let capture = capture_chat_copilot_window(&backend, 1, target).unwrap();
        assert_eq!(*backend.captured.lock(), vec![Some(11)]);
        assert_eq!(capture.window_title.as_deref(), Some("Chat with Ann"));
    }

    #[test]
    fn chat_copilot_captures_the_pinned_chat_window() {
        let backend = chat_app(4242, "WeChat", "com.tencent.xinWeChat");
        let target = pinned(&backend, 1, false).unwrap();
        let capture = capture_chat_copilot_window(&backend, 1, target).unwrap();
        assert_eq!(capture.app_name, "WeChat");
        assert_eq!(capture.bundle_id.as_deref(), Some("com.tencent.xinWeChat"));
        assert_eq!(capture.window_title.as_deref(), Some("Chat with Ann"));
        assert_eq!(capture.process_id, 4242);
        assert_eq!(capture.logical_bounds.width, 800);
        assert!(!capture.redacted);
        // The composer that was focused when the shortcut fired.
        assert_eq!(capture.focus_bounds.map(|r| r.width), Some(640));
        assert_eq!(capture.focus_role.as_deref(), Some("AXTextArea"));
    }

    #[test]
    fn chat_copilot_captures_the_pinned_window_even_after_focus_moves() {
        // Pinned while WeChat was frontmost; by capture time the consent
        // click has moved focus to Cognia (pid 7).
        let wechat = chat_app(4242, "WeChat", "com.tencent.xinWeChat");
        let target = pinned(&wechat, 7, false).unwrap();
        let now_focused_on_cognia = chat_app(7, "Cognia", "com.cognia.desktop");
        // The fake only lists its own pid, so the pinned app resolves from its
        // pinned name, never from the focused Cognia window.
        let capture = capture_chat_copilot_window(&now_focused_on_cognia, 7, target).unwrap();
        assert_eq!(capture.process_id, 4242);
        assert_eq!(capture.app_name, "WeChat");
        assert_eq!(capture.window_title.as_deref(), Some("Chat with Ann"));
    }

    #[test]
    fn chat_copilot_refuses_cognia_itself_before_asking() {
        let backend = chat_app(4242, "Cognia", "com.example.other");
        let err = pinned(&backend, 4242, false).unwrap_err();
        assert!(matches!(
            err,
            AutomationError::PermissionDenied { ref reason } if reason == CHAT_COPILOT_SELF_WINDOW
        ));
        let by_bundle = chat_app(99, "Cognia", "com.cognia.desktop");
        let target = pinned(&by_bundle, 1, false).unwrap();
        assert!(matches!(
            capture_chat_copilot_window(&by_bundle, 1, target).unwrap_err(),
            AutomationError::PermissionDenied { .. }
        ));
    }

    #[test]
    fn chat_copilot_reports_a_missing_frontmost_app() {
        struct NothingFocused(ChatAppBackend);
        impl AutomationBackend for NothingFocused {
            fn capabilities(&self) -> Capabilities {
                self.0.capabilities()
            }
            fn get_focus(&self) -> Result<ElementInfo> {
                let mut focus = self.0.get_focus()?;
                focus.process_id = None;
                Ok(focus)
            }
        }
        let backend = NothingFocused(chat_app(4242, "WeChat", "com.tencent.xinWeChat"));
        assert!(matches!(
            pin_chat_copilot_window(&backend, 1, false).unwrap_err(),
            AutomationError::PermissionDenied { ref reason } if reason == CHAT_COPILOT_NO_FRONTMOST_APP
        ));
    }

    #[test]
    fn chat_copilot_blanks_a_pinned_credential_window() {
        let backend = chat_app(4242, "WeChat", "com.tencent.xinWeChat");
        let target = pinned(&backend, 1, true).unwrap();
        let capture = capture_chat_copilot_window(&backend, 1, target).unwrap();
        assert!(capture.redacted);
        assert_ne!(capture.screenshot.bytes, tiny_png_screenshot().bytes);
    }

    /// Backend whose `get_focus` always panics. `capabilities` returns
    /// a tracked `Platform` value that lets the panic-restart test prove
    /// the *second* call lands on a fresh backend instance. Toggling via
    /// an `AtomicUsize` so the builder closure can hand out a different
    /// platform on each rebuild.
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct PanickingBackend {
        platform: Platform,
    }

    impl AutomationBackend for PanickingBackend {
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                operations: OperationCapabilities::default(),
                platform: self.platform,
                has_uia: false,
                has_input_sim: false,
                has_screenshot: false,
                has_events: false,
                has_a11y_tree: false,
                has_window_info: true,
                linux_session: None,
                monitors: vec![],
            }
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            panic!("intentional backend panic for restart test");
        }
    }

    pub(crate) struct FixtureControl {
        /// Nodes below the window.
        below: Vec<ElementInfo>,
        cut: Option<TreeCut>,
        /// How the application is found when it runs more than once.
        instances: Vec<u32>,
        /// What the desktop shows, by process, number and title.
        windows: Vec<WindowSnapshot>,
        launches: usize,
        captures: usize,
        tree_reads: usize,
        post_action_reads: Vec<(String, Option<u32>)>,
        front_window: Option<u64>,
        front_after_input: Option<u64>,
        /// The window an observation is of.
        read_window: u64,
        semantic_error: Option<(AutomationError, bool)>,
        bounds: Rect,
        focused_window: u64,
        focused_element: String,
        interrupt_after_first: bool,
        /// The call of this name is cancelled once its first input arrived.
        cancel_after_first: Option<(super::super::execution::ExecutionControl, String)>,
        panic_after_first: bool,
        pub(crate) inputs: Vec<String>,
    }

    impl FixtureControl {
        /// One window of the first instance for each title.
        pub(crate) fn show_windows(&mut self, titles: &[&str]) {
            let pid = self.instances[0];
            self.windows = (1..)
                .zip(titles)
                .map(|(id, title)| window(pid, id, title))
                .collect();
        }

        fn accept(&mut self, input: String) {
            self.inputs.push(input);
            if self.front_after_input.is_some() {
                self.front_window = self.front_after_input;
            }
        }
    }

    impl Default for FixtureControl {
        fn default() -> Self {
            Self {
                below: Vec::new(),
                cut: None,
                instances: vec![42],
                windows: Vec::new(),
                launches: 0,
                captures: 0,
                tree_reads: 0,
                post_action_reads: Vec::new(),
                front_window: None,
                front_after_input: None,
                read_window: 1,
                semantic_error: None,
                bounds: Rect {
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 600,
                },
                focused_window: 1,
                focused_element: "notes-window".into(),
                interrupt_after_first: false,
                cancel_after_first: None,
                panic_after_first: false,
                inputs: Vec::new(),
            }
        }
    }

    #[derive(Clone, Default)]
    pub(crate) struct StateFixtureBackend {
        pub(crate) control: Arc<parking_lot::Mutex<FixtureControl>>,
    }

    impl AutomationBackend for StateFixtureBackend {
        fn deliver_synthetic(
            &self,
            target: &ActionTargetContext<'_>,
            action: &UiAction,
        ) -> std::result::Result<(), NativeDeliveryError> {
            let kind = if matches!(
                action,
                UiAction::TypeText { .. } | UiAction::PressKey { .. }
            ) {
                TargetActionKind::Keyboard
            } else {
                TargetActionKind::Pointer
            };
            self.validate_action_target(target, kind)?;
            let mut emitted = false;
            let result = (|| -> Result<()> {
                match action {
                    UiAction::TypeText { text } => {
                        self.control.lock().accept(format!("type:{text}"));
                        Ok(())
                    }
                    UiAction::Click { button, count } => {
                        let point = target.point.ok_or(AutomationError::StaleElement)?;
                        for _ in 0..count.unwrap_or(1) {
                            super::super::execution::checkpoint()?;
                            self.validate_action_target(target, kind)?;
                            emitted = true;
                            let mut live = self.control.lock();
                            live.accept(format!("click:{button:?}:{},{}", point.x, point.y));
                            if live.interrupt_after_first {
                                live.focused_window = 2;
                            }
                            if let Some((control, name)) = live.cancel_after_first.take() {
                                control.cancel_operation(&name);
                            }
                            let panic_after_first = live.panic_after_first;
                            drop(live);
                            assert!(!panic_after_first, "fixture panic after delivered input");
                        }
                        Ok(())
                    }
                    _ => Err(AutomationError::UnsupportedPlatform),
                }
            })();
            result.map_err(|error| NativeDeliveryError {
                error,
                may_have_delivered: emitted,
            })
        }
        fn input_focus(
            &self,
            _app: &super::super::session::ResolvedApplication,
        ) -> Result<Option<ElementRef>> {
            Ok(Some(ElementRef(
                self.control.lock().focused_element.clone(),
            )))
        }

        fn validate_action_target(
            &self,
            target: &ActionTargetContext<'_>,
            kind: TargetActionKind,
        ) -> Result<()> {
            let live = self.control.lock();
            if matches!(kind, TargetActionKind::Pointer | TargetActionKind::Keyboard) {
                let mut surface = target.surface.clone();
                surface.logical_bounds = live.bounds;
                super::super::backend::validate_live_surface(target.surface, &surface)?;
                if live.focused_window != target.surface.window_id.unwrap_or_default() {
                    return Err(AutomationError::PermissionDenied {
                        reason: "window focus changed".into(),
                    });
                }
            }
            if kind == TargetActionKind::Keyboard {
                let expected = target
                    .element
                    .map(|e| &e.element_ref)
                    .or(target.input_focus)
                    .ok_or(AutomationError::StaleElement)?;
                if expected.0 != live.focused_element {
                    return Err(AutomationError::PermissionDenied {
                        reason: "input control changed".into(),
                    });
                }
            }
            Ok(())
        }

        fn focus_action_target(&self, target: &ActionTargetContext<'_>) -> NativeDelivery {
            let mut live = self.control.lock();
            live.focused_window = target
                .surface
                .window_id
                .ok_or(AutomationError::StaleElement)?;
            if let Some(element) = target.element {
                live.focused_element = element.element_ref.0.clone();
            }
            Ok(())
        }

        fn resolve_application(
            &self,
            locator: &AppLocator,
            allow_launch: bool,
        ) -> Result<crate::automation::session::ResolvedApplication> {
            if self.control.lock().instances.is_empty() {
                if !allow_launch {
                    return Err(AutomationError::ElementNotFound);
                }
                let mut control = self.control.lock();
                control.launches += 1;
                control.instances = vec![42];
            }
            self.list_applications()?
                .into_iter()
                .find(|app| locator.names(app))
                .ok_or(AutomationError::ElementNotFound)
        }

        fn capabilities(&self) -> Capabilities {
            Capabilities {
                operations: OperationCapabilities::default(),
                platform: Platform::Macos,
                has_uia: false,
                has_input_sim: true,
                has_screenshot: true,
                has_events: true,
                has_a11y_tree: true,
                has_window_info: true,
                linux_session: None,
                monitors: vec![MonitorInfo {
                    id: "main".into(),
                    name: "Main".into(),
                    x: 0,
                    y: 0,
                    width: 1_600,
                    height: 1_200,
                    is_primary: true,
                    scale_factor: 2.0,
                }],
            }
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            let control = self.control.lock();
            Ok(ElementInfo {
                element_ref: ElementRef(control.focused_element.clone()),
                name: Some("Notes".into()),
                automation_id: Some("main-window".into()),
                control_type: Some("window".into()),
                class_name: None,
                bounding_rect: Some(control.bounds),
                is_enabled: true,
                is_focused: true,
                process_id: Some(42),
                process_name: Some("Notes".into()),
                window_title: Some(
                    if control.focused_window == 1 {
                        "Notes"
                    } else {
                        "Sibling"
                    }
                    .into(),
                ),
                children: None,
            })
        }
        fn read_tree(&self, _r: Option<ElementRef>, _o: TreeOpts) -> Result<Vec<ElementInfo>> {
            Ok(vec![self.get_focus()?])
        }
        fn read_application_tree(
            &self,
            app: &crate::automation::session::ResolvedApplication,
            window: Option<u32>,
            opts: TreeOpts,
        ) -> Result<CollectedTree> {
            let mut root = self.get_focus()?;
            root.process_id = Some(app.process_id);
            let mut control = self.control.lock();
            // The application has two windows, 1 and 2.
            control.read_window = match window {
                None => 1,
                Some(window @ 1..=2) => u64::from(window),
                Some(_) => return Err(AutomationError::ElementNotFound),
            };
            control.tree_reads += 1;
            let whole = opts.max_depth.is_none_or(|depth| depth > 1);
            root.children = (whole && !control.below.is_empty()).then(|| control.below.clone());
            Ok(CollectedTree {
                roots: vec![root],
                cut: control
                    .cut
                    .or((!whole && !control.below.is_empty()).then_some(TreeCut::DepthLimit)),
            })
        }
        fn read_post_action_tree(
            &self,
            app: &crate::automation::session::ResolvedApplication,
            root: &ElementRef,
            opts: TreeOpts,
        ) -> Result<CollectedTree> {
            self.control
                .lock()
                .post_action_reads
                .push((root.0.clone(), opts.max_depth));
            let window = self.control.lock().read_window as u32;
            self.read_application_tree(app, Some(window), opts)
        }
        fn list_applications(
            &self,
        ) -> Result<Vec<crate::automation::session::ResolvedApplication>> {
            let instances = self.control.lock().instances.clone();
            Ok(instances
                .into_iter()
                .map(
                    |process_id| crate::automation::session::ResolvedApplication {
                        bundle_id: None,
                        path: None,
                        display_name: "Notes".into(),
                        process_id,
                    },
                )
                .collect())
        }
        fn list_windows(&self) -> Vec<WindowSnapshot> {
            self.control.lock().windows.clone()
        }
        fn front_window(&self, _process_id: u32) -> Result<super::super::backend::FrontWindow> {
            let id = self
                .control
                .lock()
                .front_window
                .ok_or(AutomationError::UnsupportedPlatform)?;
            Ok(super::super::backend::FrontWindow { id, title: None })
        }
        fn semantic_click(
            &self,
            element: &ElementRef,
            button: Option<MouseButton>,
            count: Option<u32>,
        ) -> NativeDelivery {
            let mut control = self.control.lock();
            if let Some((error, may_have_delivered)) = control.semantic_error.clone() {
                return Err(NativeDeliveryError {
                    error,
                    may_have_delivered,
                });
            }
            if !super::super::platform::shared::pointer::native_click_eligible(button, count) {
                return Err(AutomationError::UnsupportedPlatform.into());
            }
            control.accept(format!("press:{}", element.0));
            Ok(())
        }
        fn semantic_action(
            &self,
            element: &ElementRef,
            action: &SemanticAction<'_>,
        ) -> NativeDelivery {
            self.control
                .lock()
                .accept(format!("{action:?}:{}", element.0));
            Ok(())
        }
        fn screenshot_application(
            &self,
            app: &crate::automation::session::ResolvedApplication,
            _window: Option<WindowHint<'_>>,
            opts: ScreenshotOpts,
        ) -> Result<crate::automation::backend::ApplicationScreenshot> {
            let mut control = self.control.lock();
            assert!(control.instances.contains(&app.process_id));
            control.captures += 1;
            let window = control.read_window;
            drop(control);
            Ok(crate::automation::backend::ApplicationScreenshot {
                screenshot: self.screenshot(opts)?,
                window_id: Some(window),
                display_id: Some("main".into()),
                logical_bounds: self.get_focus()?.bounding_rect.unwrap(),
                scale_factor: 2.0,
            })
        }
        fn screenshot(&self, _o: ScreenshotOpts) -> Result<Screenshot> {
            Ok(Screenshot {
                bytes: "cG5n".into(),
                width: 1_600,
                height: 1_200,
                captured_at: unix_time_millis(),
                format: ImageFormat::Png,
                source_width: None,
                source_height: None,
            })
        }
        fn cursor_position(&self) -> Result<Point> {
            Ok(Point { x: 0, y: 0 })
        }
        fn pick_at_point(&self, _p: Point) -> Result<ElementInfo> {
            self.get_focus()
        }
    }

    #[tokio::test]
    async fn worker_get_app_state_couples_tree_screenshot_and_fresh_turn_token() {
        let h = Worker::spawn(|| Box::new(StateFixtureBackend::default()));
        let state = h
            .get_app_state(
                "session:worker".into(),
                "turn:worker".into(),
                AppLocator::DisplayName {
                    display_name: "Notes".into(),
                },
                GetAppStateOptions::default(),
                false,
                ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 0,
                    max_height: 0,
                },
            )
            .await
            .expect("app state");

        assert_eq!(state.app.display_name, "Notes");
        assert_eq!(state.tree.nodes.len(), 1);
        assert_eq!(
            state.screenshot.as_ref().map(|shot| shot.width),
            Some(1_600)
        );
        assert_eq!(state.surface.scale_factor, 2.0);
        assert!(!state.turn_token.is_empty());
        h.shutdown().await;
    }

    #[tokio::test]
    async fn worker_action_consumes_the_revision_token_and_returns_evidence() {
        let backend = StateFixtureBackend::default();
        let control = backend.control.clone();
        let h = Worker::spawn(move || Box::new(backend.clone()));
        let state = h
            .get_app_state(
                "session:action".into(),
                "turn:action".into(),
                AppLocator::DisplayName {
                    display_name: "Notes".into(),
                },
                GetAppStateOptions::default(),
                false,
                ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 0,
                    max_height: 0,
                },
            )
            .await
            .expect("app state");
        let request = ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Element {
                handle: state.tree.nodes[0].handle.clone(),
            },
            action: UiAction::Click {
                button: None,
                count: None,
            },
            strategy: ActionStrategy::Semantic,
        };

        let before = control.lock().tree_reads;
        let result = h
            .perform_action(request.clone(), "turn:action".into())
            .await
            .expect("action result");
        assert_eq!(control.lock().tree_reads - before, 1);
        // The window that was observed, as deep as it was observed.
        assert_eq!(
            control.lock().post_action_reads,
            vec![("notes-window".to_string(), None)]
        );
        assert_eq!(result.status, ActionStatus::Unknown);
        assert_eq!(result.before_revision, 1);
        assert_eq!(result.after_revision, Some(2));
        assert!(!result.evidence.is_empty());

        let error = h
            .perform_action(request, "turn:action".into())
            .await
            .expect_err("turn token must be single-use");
        assert!(matches!(error, AutomationError::PermissionDenied { .. }));
        h.shutdown().await;
    }

    fn notes() -> AppLocator {
        AppLocator::DisplayName {
            display_name: "Notes".into(),
        }
    }

    fn unscaled() -> ScreenshotScalingSettings {
        ScreenshotScalingSettings {
            enabled: false,
            ..Default::default()
        }
    }

    /// Runs calls of an agent under the access rules of the settings.
    struct Ruled {
        worker: AutomationHandle,
        control: Arc<parking_lot::Mutex<FixtureControl>>,
        enforcement: crate::automation::dispatcher::Enforcement,
    }

    impl Ruled {
        fn new(admitted: Whitelist, policy: policy::Policy) -> Self {
            let (worker, control) = fixture_worker();
            let gate = PermissionGate::new(AutomationSettings {
                enabled: true,
                default_tier: Tier::Whitelist,
                ..Default::default()
            });
            let enforcement = crate::automation::dispatcher::Enforcement {
                execution: Some(worker.execution_control()),
                gate,
                audit: crate::automation::audit::AuditRing::new(),
                consent: crate::automation::consent::ConsentBroker::new(),
                policy: policy::PolicyState::new(policy),
                consent_event_sink: None,
            };
            let ruled = Self {
                worker,
                control,
                enforcement,
            };
            ruled.admit(admitted);
            ruled
        }

        fn admit(&self, admitted: Whitelist) {
            self.enforcement
                .gate
                .update(|settings| settings.whitelist = admitted);
        }

        async fn run<T>(
            &self,
            command: &str,
            call: impl std::future::Future<Output = Result<T>>,
        ) -> Result<T> {
            let gctx = crate::automation::dispatcher::GateContext::new(Surface::ComputerUse);
            crate::automation::dispatcher::run_gated_enf(
                None,
                &self.enforcement,
                gctx,
                command,
                || call,
            )
            .await
        }

        async fn look(&self, options: GetAppStateOptions) -> Result<UiStateRevision> {
            self.run("get_app_state", look(&self.worker, "ruled", options))
                .await
        }

        async fn click(&self, state: &UiStateRevision) -> Result<ActionResult> {
            let click = UiAction::Click {
                button: None,
                count: None,
            };
            let request = on_root(state, click, ActionStrategy::Auto);
            self.run(
                "perform_action",
                self.worker.perform_action(request, "turn".into()),
            )
            .await
        }

        fn last_row(&self) -> crate::automation::audit::AuditEntry {
            self.enforcement.audit.snapshot().pop().expect("a row")
        }
    }

    fn only(process: &[&str], titles: &[&str]) -> Whitelist {
        let owned = |list: &[&str]| list.iter().map(|entry| entry.to_string()).collect();
        Whitelist {
            process_names: owned(process),
            window_title_patterns: owned(titles),
        }
    }

    #[tokio::test]
    async fn an_admission_rule_binds_the_application_a_call_really_works_on() {
        // The caller names no process, so only the worker can tell.
        for (rule, admitted) in [
            (only(&["WeChat"], &[]), false),
            (only(&["notes"], &[]), true),
            (only(&[], &["*Chat*"]), false),
            (only(&[], &["Note*"]), true),
            (only(&[], &[]), true),
        ] {
            let ruled = Ruled::new(rule.clone(), Default::default());
            let state = ruled.look(Default::default()).await;
            let row = ruled.last_row();
            assert_eq!(row.process_name.as_deref(), Some("Notes"), "{rule:?}");
            assert_eq!(row.window_title.as_deref(), Some("Notes"));
            if admitted {
                assert_eq!(row.decision, crate::automation::audit::Decision::Allow);
                ruled.click(&state.unwrap()).await.unwrap();
                assert_eq!(ruled.last_row().process_name.as_deref(), Some("Notes"));
                assert_eq!(ruled.control.lock().inputs.len(), 1);
            } else {
                assert!(matches!(state, Err(AutomationError::WhitelistMiss)));
                assert_eq!(row.decision, crate::automation::audit::Decision::Deny);
                assert_eq!(ruled.control.lock().captures, 0);
            }
            ruled.worker.shutdown().await;
        }
    }

    #[tokio::test]
    async fn a_rule_that_changed_since_the_observation_stops_everything_built_on_it() {
        let ruled = Ruled::new(only(&["Notes"], &[]), Default::default());
        let state = ruled.look(Default::default()).await.unwrap();
        ruled.admit(only(&["WeChat"], &[]));
        assert!(matches!(
            ruled.click(&state).await,
            Err(AutomationError::WhitelistMiss)
        ));
        let row = ruled.last_row();
        assert_eq!(row.decision, crate::automation::audit::Decision::Deny);
        assert_eq!(row.process_name.as_deref(), Some("Notes"));
        let (session, lineage) = (state.session_id.clone(), state.lineage_id.clone());
        let handle = state.tree.nodes[0].handle.clone();
        let whole = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        let worker = &ruled.worker;
        let zoom = worker.zoom_region(session.clone(), lineage.clone(), 1, whole);
        let query = worker.query_elements(session, lineage, 1, Default::default(), 10);
        let expand = worker.expand_element(handle, None, 10);
        assert!(matches!(
            ruled.run("zoom", zoom).await,
            Err(AutomationError::WhitelistMiss)
        ));
        assert!(matches!(
            ruled.run("query_elements", query).await,
            Err(AutomationError::WhitelistMiss)
        ));
        assert!(matches!(
            ruled.run("expand_element", expand).await,
            Err(AutomationError::WhitelistMiss)
        ));
        assert!(ruled.control.lock().inputs.is_empty());
        ruled.worker.shutdown().await;
    }

    #[tokio::test]
    async fn an_application_the_rules_leave_out_is_not_even_started() {
        for (rule, launches) in [(only(&["WeChat"], &[]), 0), (only(&["Notes"], &[]), 1)] {
            let ruled = Ruled::new(rule, Default::default());
            ruled.control.lock().instances.clear();
            let opened = ruled
                .look(GetAppStateOptions {
                    allow_launch: true,
                    ..Default::default()
                })
                .await;
            assert_eq!(opened.is_ok(), launches == 1);
            assert_eq!(ruled.control.lock().launches, launches);
            ruled.worker.shutdown().await;
        }
    }

    #[tokio::test]
    async fn a_restriction_is_checked_against_the_real_window_and_place() {
        let policy = |process: &str, title: &str, x: i32| policy::Policy {
            allowed_process_names: vec![process.into()],
            allowed_window_title_patterns: vec![title.into()],
            // The fixture's window is 800 points wide; its middle is at 400.
            forbidden_screen_regions: vec![policy::ScreenRect {
                x,
                y: 200,
                width: 200,
                height: 200,
            }],
            ..Default::default()
        };
        for (restriction, seen, clicked) in [
            (policy("Chrome", "^Notes$", 600), false, false),
            (policy("Notes", "^Bank$", 600), false, false),
            (policy("Notes", "^Notes$", 300), true, false),
            (policy("Notes", "^Notes$", 600), true, true),
        ] {
            let ruled = Ruled::new(Default::default(), restriction.clone());
            let state = ruled.look(Default::default()).await;
            assert_eq!(state.is_ok(), seen, "{restriction:?}");
            if let Ok(state) = state {
                let result = ruled.click(&state).await;
                assert_eq!(result.is_ok(), clicked, "{restriction:?}: {result:?}");
            }
            if !clicked {
                let row = ruled.last_row();
                assert_eq!(row.decision, crate::automation::audit::Decision::Deny);
                assert!(row.reason.unwrap().starts_with("policy_deny: "));
            }
            assert_eq!(ruled.control.lock().inputs.len(), usize::from(clicked));
            ruled.worker.shutdown().await;
        }
    }

    fn fixture_worker() -> (AutomationHandle, Arc<parking_lot::Mutex<FixtureControl>>) {
        let backend = StateFixtureBackend::default();
        let control = backend.control.clone();
        (Worker::spawn(move || Box::new(backend.clone())), control)
    }

    async fn look(
        worker: &AutomationHandle,
        session: &str,
        options: GetAppStateOptions,
    ) -> Result<UiStateRevision> {
        worker
            .get_app_state(
                session.into(),
                "turn".into(),
                notes(),
                options,
                false,
                unscaled(),
            )
            .await
    }

    fn on_root(
        state: &UiStateRevision,
        action: UiAction,
        strategy: ActionStrategy,
    ) -> ActionRequest {
        ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Element {
                handle: state.tree.nodes[0].handle.clone(),
            },
            action,
            strategy,
        }
    }

    fn row(name: &str) -> ElementInfo {
        ElementInfo {
            element_ref: ElementRef(format!("ref:{name}")),
            name: Some(name.into()),
            automation_id: None,
            control_type: Some("row".into()),
            class_name: None,
            bounding_rect: None,
            is_enabled: true,
            is_focused: false,
            process_id: Some(42),
            process_name: None,
            window_title: None,
            children: None,
        }
    }

    fn kinds(result: &ActionResult) -> Vec<&str> {
        result
            .evidence
            .iter()
            .map(|one| one.kind.as_str())
            .collect()
    }

    #[tokio::test]
    async fn a_chosen_instance_is_observed_or_nothing_is() {
        let (h, control) = fixture_worker();
        control.lock().instances = vec![100, 200];
        let chosen = |process_id| GetAppStateOptions {
            process_id: Some(process_id),
            ..Default::default()
        };
        let state = look(&h, "s", chosen(200)).await.unwrap();
        assert_eq!(state.app.process_id, 200);
        assert_eq!(state.tree.nodes[0].element.process_id, Some(200));

        let reads = control.lock().tree_reads;
        let gone = look(&h, "s", chosen(300)).await.unwrap_err();
        assert!(matches!(gone, AutomationError::ElementNotFound));
        // The process id alone does not make it the application asked for.
        let other = h
            .get_app_state(
                "s".into(),
                "turn".into(),
                AppLocator::DisplayName {
                    display_name: "Mail".into(),
                },
                chosen(200),
                false,
                unscaled(),
            )
            .await
            .unwrap_err();
        assert!(matches!(other, AutomationError::ElementNotFound));
        assert_eq!(control.lock().tree_reads, reads);
        h.shutdown().await;
    }

    #[tokio::test]
    async fn a_chosen_window_of_an_instance_is_observed_or_nothing_is() {
        let (h, control) = fixture_worker();
        control.lock().instances = vec![100, 200];
        let chosen = |process_id, window_id| GetAppStateOptions {
            process_id,
            window_id: Some(window_id),
            ..Default::default()
        };
        // The front window is 1.
        let state = look(&h, "s", chosen(Some(200), 2)).await.unwrap();
        assert_eq!(state.app.process_id, 200);
        assert_eq!(state.surface.window_id, Some(2));

        // Gone with its window, and gone with its process: never the other one.
        let captures = control.lock().captures;
        for (process_id, window_id) in [(200, 9), (300, 2)] {
            let gone = look(&h, "s", chosen(Some(process_id), window_id))
                .await
                .unwrap_err();
            assert!(matches!(gone, AutomationError::ElementNotFound));
        }
        let whose = look(&h, "s", chosen(None, 2)).await.unwrap_err();
        assert!(whose.to_string().contains("processId"));
        assert_eq!(control.lock().captures, captures);

        // A task that was given a window cannot choose another.
        control.lock().instances = vec![42];
        for window_id in [1, 2] {
            let seen = inside(&h, 42, 2, look(&h, "s", chosen(Some(42), window_id))).await;
            assert_eq!(seen.is_ok(), window_id == 2);
        }
        h.shutdown().await;
    }

    #[tokio::test]
    async fn a_window_that_was_swapped_during_the_capture_is_not_shown() {
        struct Swapped(StateFixtureBackend);
        impl AutomationBackend for Swapped {
            fn capabilities(&self) -> Capabilities {
                self.0.capabilities()
            }
            fn get_focus(&self) -> Result<ElementInfo> {
                self.0.get_focus()
            }
            fn list_applications(
                &self,
            ) -> Result<Vec<crate::automation::session::ResolvedApplication>> {
                self.0.list_applications()
            }
            fn read_application_tree(
                &self,
                app: &crate::automation::session::ResolvedApplication,
                window: Option<u32>,
                opts: TreeOpts,
            ) -> Result<CollectedTree> {
                let tree = self.0.read_application_tree(app, window, opts);
                self.0.control.lock().read_window = 1;
                tree
            }
            fn screenshot_application(
                &self,
                app: &crate::automation::session::ResolvedApplication,
                window: Option<WindowHint<'_>>,
                opts: ScreenshotOpts,
            ) -> Result<crate::automation::backend::ApplicationScreenshot> {
                self.0.screenshot_application(app, window, opts)
            }
        }
        let h = Worker::spawn(|| Box::new(Swapped(StateFixtureBackend::default())));
        let chosen = GetAppStateOptions {
            process_id: Some(42),
            window_id: Some(2),
            ..Default::default()
        };
        let swapped = look(&h, "s", chosen).await.unwrap_err();
        assert!(matches!(swapped, AutomationError::ElementNotFound));
        h.shutdown().await;
    }

    fn window(pid: u32, id: u32, title: &str) -> WindowSnapshot {
        WindowSnapshot {
            id,
            pid,
            app_name: "Notes".into(),
            title: title.into(),
            rect: Rect {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            },
            minimized: false,
            focused: id == 2,
            ordinary: true,
            z: 0,
        }
    }

    fn choices(apps: &[RunningApplication]) -> Vec<(u32, Vec<u32>)> {
        apps.iter()
            .map(|app| {
                let windows = app.windows.iter().map(|window| window.window_id);
                (app.app.process_id, windows.collect())
            })
            .collect()
    }

    #[tokio::test]
    async fn the_windows_of_each_instance_are_listed_to_choose_from() {
        let (h, control) = fixture_worker();
        {
            let mut control = control.lock();
            control.instances = vec![100, 200];
            control.windows = vec![
                window(100, 1, "Draft"),
                window(200, 2, "Plan"),
                window(200, 3, "Privacy error"),
                window(300, 4, "Of an application that is not listed"),
                WindowSnapshot {
                    minimized: true,
                    ..window(200, 5, "Away")
                },
                WindowSnapshot {
                    ordinary: false,
                    ..window(200, 6, "A menu")
                },
            ];
        }
        let apps = h.list_apps().await.unwrap();
        assert_eq!(choices(&apps), [(100, vec![1]), (200, vec![2])]);
        let listed = serde_json::to_value(&apps).unwrap();
        assert_eq!(listed[1]["processId"], 200);
        assert_eq!(
            listed[1]["windows"],
            json!([{ "windowId": 2, "title": "Plan", "focused": true }])
        );

        // What the rules keep from a caller is not named to it either, and the
        // call is still about no application of its own.
        let rule = Arc::new(super::super::execution::TargetRule::new(
            |target, _| match target.window_title.as_deref() {
                Some("Plan") => Err(AutomationError::WhitelistMiss),
                _ => Ok(()),
            },
        ));
        let call = h.execution_control().admit(None, None, false).unwrap();
        let apps = call
            .with_target_rule(rule.clone())
            .scope(h.list_apps())
            .await
            .unwrap();
        assert_eq!(choices(&apps), [(100, vec![1]), (200, vec![])]);
        assert!(rule.found().is_none() && !rule.refused());

        control.lock().windows.clear();
        let bare = serde_json::to_value(h.list_apps().await.unwrap()).unwrap();
        assert!(bare[0].get("windows").is_none());
        h.shutdown().await;
    }

    /// Runs `call` as a call that has to stay in one window.
    async fn inside<T>(
        worker: &AutomationHandle,
        process_id: u32,
        window_id: u32,
        call: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        let admission = worker.execution_control().admit(None, None, false).unwrap();
        admission
            .in_window(OnlyWindow {
                process_id,
                window_id,
            })
            .scope(call)
            .await
    }

    #[tokio::test]
    async fn a_task_with_a_chosen_window_sees_and_uses_nothing_else() {
        let (h, control) = fixture_worker();
        control.lock().instances = vec![42, 200];
        control.lock().windows = [(42, 1), (42, 2), (200, 3)]
            .map(|(pid, id)| window(pid, id, "Notes"))
            .to_vec();
        let any = GetAppStateOptions::default;

        // The front window is 1, and the chosen one is read all the same.
        let state = inside(&h, 42, 2, look(&h, "s", any())).await.unwrap();
        assert_eq!(state.surface.window_id, Some(2));
        let apps = inside(&h, 42, 2, h.list_apps()).await.unwrap();
        assert_eq!(choices(&apps), [(42, vec![2])]);

        // Another instance, another application and a new one are refused.
        let other = GetAppStateOptions {
            process_id: Some(200),
            ..Default::default()
        };
        let mail = h.get_app_state(
            "s".into(),
            "turn".into(),
            AppLocator::DisplayName {
                display_name: "Mail".into(),
            },
            GetAppStateOptions {
                allow_launch: true,
                ..Default::default()
            },
            false,
            unscaled(),
        );
        assert!(inside(&h, 42, 2, look(&h, "s", other)).await.is_err());
        assert!(inside(&h, 42, 2, mail).await.is_err());
        assert_eq!(control.lock().launches, 0);

        // A window or an application that is gone is never replaced.
        for (process_id, window_id) in [(42, 9), (77, 2)] {
            let gone = inside(&h, process_id, window_id, look(&h, "s", any()))
                .await
                .unwrap_err();
            assert_eq!(gone.to_string(), OnlyWindow::gone().to_string());
        }
        h.shutdown().await;
    }

    #[tokio::test]
    async fn what_was_seen_of_another_window_is_of_no_use_to_the_task() {
        let (h, control) = fixture_worker();
        let state = look(&h, "s", GetAppStateOptions::default()).await.unwrap();
        assert_eq!(state.surface.window_id, Some(1));
        let click = UiAction::Click {
            button: None,
            count: None,
        };
        let act = |request| h.perform_action(request, "turn".into());

        let query = h.query_elements(
            "s".into(),
            state.lineage_id.clone(),
            state.revision,
            Locator::default(),
            5,
        );
        assert!(inside(&h, 42, 2, query).await.is_err());
        let request = on_root(&state, click.clone(), ActionStrategy::Auto);
        assert!(inside(&h, 42, 2, act(request)).await.is_err());
        assert!(control.lock().inputs.is_empty());

        let state = inside(&h, 42, 2, look(&h, "s", GetAppStateOptions::default()))
            .await
            .unwrap();
        let switch = UiAction::PressKey {
            chord: KeyChord("cmd+tab".into()),
        };
        let request = on_root(&state, switch, ActionStrategy::Auto);
        assert!(inside(&h, 42, 2, act(request)).await.is_err());
        assert!(control.lock().inputs.is_empty());
        let request = on_root(&state, click, ActionStrategy::Auto);
        inside(&h, 42, 2, act(request)).await.unwrap();
        assert_eq!(control.lock().inputs.len(), 1);
        h.shutdown().await;
    }

    #[tokio::test]
    async fn nothing_is_kept_of_a_one_shot_session() {
        let (h, _) = fixture_worker();
        let once = GetAppStateOptions {
            one_shot: true,
            ..Default::default()
        };
        let state = look(&h, "once", once).await.unwrap();
        assert_eq!(state.tree.nodes.len(), 1);
        let asked_again = h
            .query_elements(
                state.session_id.clone(),
                state.lineage_id.clone(),
                state.revision,
                Locator::default(),
                10,
            )
            .await;
        assert!(matches!(asked_again, Err(AutomationError::StaleElement)));
        let action = on_root(&state, UiAction::Focus, ActionStrategy::Semantic);
        assert!(h.perform_action(action, "turn".into()).await.is_err());
        h.shutdown().await;
    }

    /// The caller asked for one node and one level. What happens after the
    /// action has to be judged by the same measure, or an untouched window
    /// looks changed.
    #[tokio::test]
    async fn an_untouched_window_is_unchanged_whatever_the_caller_asked_to_see() {
        for options in [
            GetAppStateOptions {
                max_nodes: 1,
                ..Default::default()
            },
            GetAppStateOptions {
                max_depth: Some(1),
                ..Default::default()
            },
        ] {
            let (h, control) = fixture_worker();
            control.lock().below = (0..5).map(|index| row(&format!("row {index}"))).collect();
            let state = look(&h, "s", options.clone()).await.unwrap();
            assert_eq!(state.tree.nodes.len(), 1);
            assert!(state.tree.truncated);
            let result = h
                .perform_action(
                    on_root(
                        &state,
                        UiAction::Click {
                            button: None,
                            count: None,
                        },
                        ActionStrategy::Semantic,
                    ),
                    "turn".into(),
                )
                .await
                .unwrap();
            assert!(kinds(&result).contains(&"treeUnchanged"), "{result:?}");
            assert_eq!(
                control.lock().post_action_reads,
                vec![("notes-window".to_string(), options.max_depth)]
            );
            h.shutdown().await;
        }
    }

    #[tokio::test]
    async fn the_next_snapshot_tells_what_changed_since_the_last_one_shown() {
        let (h, control) = fixture_worker();
        control.lock().below = vec![row("first")];
        let before = look(&h, "s", Default::default()).await.unwrap();
        // The action adds a row, which the observation after it already sees.
        let click = on_root(
            &before,
            UiAction::Click {
                button: None,
                count: None,
            },
            ActionStrategy::Semantic,
        );
        control.lock().below.push(row("second"));
        let result = h.perform_action(click, "turn".into()).await.unwrap();
        assert!(kinds(&result).contains(&"treeChanged"));
        let after = look(&h, "s", Default::default()).await.unwrap();
        let diff = after.diff.expect("compared with the last snapshot");
        assert_eq!(diff.from_revision, before.revision);
        assert_eq!(
            diff.added
                .iter()
                .map(|one| one.name.as_deref())
                .collect::<Vec<_>>(),
            vec![Some("second")]
        );
        h.shutdown().await;
    }

    #[tokio::test]
    async fn an_action_says_when_it_cannot_compare_and_when_another_window_came_up() {
        let (h, control) = fixture_worker();
        control.lock().front_window = Some(1);
        let click = UiAction::Click {
            button: None,
            count: None,
        };
        let state = look(&h, "s", Default::default()).await.unwrap();
        control.lock().cut = Some(TreeCut::TimeBudget);
        let result = h
            .perform_action(
                on_root(&state, click.clone(), ActionStrategy::Semantic),
                "turn".into(),
            )
            .await
            .unwrap();
        assert!(kinds(&result).contains(&"treeNotCompared"), "{result:?}");
        assert!(!kinds(&result).contains(&"windowChanged"));

        control.lock().cut = None;
        control.lock().front_after_input = Some(2);
        let state = look(&h, "s", Default::default()).await.unwrap();
        let result = h
            .perform_action(
                on_root(&state, click, ActionStrategy::Semantic),
                "turn".into(),
            )
            .await
            .unwrap();
        assert!(kinds(&result).contains(&"windowChanged"), "{result:?}");
        h.shutdown().await;
    }

    #[tokio::test]
    async fn a_reversed_selection_is_refused_before_the_control_is_asked() {
        let (h, control) = fixture_worker();
        let state = look(&h, "s", Default::default()).await.unwrap();
        let result = h
            .perform_action(
                on_root(
                    &state,
                    UiAction::SelectText { start: 5, end: 2 },
                    ActionStrategy::Semantic,
                ),
                "turn".into(),
            )
            .await
            .unwrap();
        assert_eq!(result.status, ActionStatus::NotDelivered);
        assert_eq!(
            result.delivery.unwrap().disposition,
            DeliveryDisposition::NotDelivered
        );
        assert!(control.lock().inputs.is_empty());
        h.shutdown().await;
    }

    /// The control may have done it before it answered with an error.
    #[tokio::test]
    async fn auto_does_not_click_again_after_an_uncertain_press() {
        let (h, control) = fixture_worker();
        let state = look(&h, "s", Default::default()).await.unwrap();
        control.lock().semantic_error = Some((
            AutomationError::BackendError {
                message: "the application answered with an error".into(),
            },
            true,
        ));
        let result = h
            .perform_action(
                on_root(
                    &state,
                    UiAction::Click {
                        button: None,
                        count: None,
                    },
                    ActionStrategy::Auto,
                ),
                "turn".into(),
            )
            .await
            .unwrap();
        assert_eq!(result.status, ActionStatus::Unknown);
        assert_eq!(
            result.delivery.unwrap().disposition,
            DeliveryDisposition::Uncertain
        );
        assert!(control.lock().inputs.is_empty());
        h.shutdown().await;
    }

    #[tokio::test]
    async fn a_strategy_and_a_target_that_contradict_each_other_cost_nothing() {
        let (h, control) = fixture_worker();
        let state = look(&h, "s", Default::default()).await.unwrap();
        let at_point = |action, strategy| ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Pixel {
                target: super::super::session::PixelTarget {
                    session_id: state.session_id.clone(),
                    lineage_id: state.lineage_id.clone(),
                    revision: state.revision,
                    point: Point { x: 100, y: 100 },
                    screenshot_width: state.surface.pixel_width,
                    screenshot_height: state.surface.pixel_height,
                },
            },
            action,
            strategy,
        };
        let click = UiAction::Click {
            button: None,
            count: None,
        };
        let error = h
            .perform_action(
                at_point(click.clone(), ActionStrategy::Semantic),
                "turn".into(),
            )
            .await
            .unwrap_err();
        assert!(matches!(error, AutomationError::PermissionDenied { .. }));
        assert!(control.lock().inputs.is_empty());
        // The observation is still good for the corrected request.
        let result = h
            .perform_action(at_point(click, ActionStrategy::Pixel), "turn".into())
            .await
            .unwrap();
        assert_eq!(result.method, Some(ActionMethod::Synthetic));
        let state = look(&h, "s", Default::default()).await.unwrap();
        let focus = ActionRequest {
            turn_token: state.turn_token.clone(),
            target: ActionTarget::Pixel {
                target: super::super::session::PixelTarget {
                    session_id: state.session_id.clone(),
                    lineage_id: state.lineage_id.clone(),
                    revision: state.revision,
                    point: Point { x: 100, y: 100 },
                    screenshot_width: state.surface.pixel_width,
                    screenshot_height: state.surface.pixel_height,
                },
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        assert!(h.perform_action(focus, "turn".into()).await.is_ok());
        h.shutdown().await;
    }

    #[test]
    fn a_background_target_that_got_the_keyboard_is_noticed_by_window_too() {
        let at = |process_id, target_window| Foreground {
            process_id,
            target_window,
        };
        let judge = |before, after| activation(before, after, 42, Some(7));
        // Nothing moved, and the user switched to a third application.
        assert_eq!(judge(at(1, 9), Some(at(1, 9))), None);
        assert_eq!(judge(at(1, 9), Some(at(5, 9))), None);
        // The target was in use already.
        assert_eq!(judge(at(42, 7), Some(at(42, 7))), None);
        assert_eq!(judge(at(42, 7), Some(at(42, 9))), None);
        // The application came up, or its other document gave way to the target.
        let raised = Some(BACKGROUND_TARGET_ACTIVATED);
        assert_eq!(judge(at(1, 7), Some(at(42, 7))), raised);
        assert_eq!(judge(at(42, 9), Some(at(42, 7))), raised);
        assert_eq!(judge(at(1, 9), None), Some("foregroundUnreadable"));
    }

    #[tokio::test]
    async fn adversarial_auto_never_falls_back_after_a_semantic_safety_refusal() {
        let backend = StateFixtureBackend::default();
        let control = backend.control.clone();
        let h = Worker::spawn(move || Box::new(backend.clone()));
        let state = h
            .get_app_state(
                "adversarial".into(),
                "turn".into(),
                AppLocator::DisplayName {
                    display_name: "Notes".into(),
                },
                GetAppStateOptions::default(),
                false,
                ScreenshotScalingSettings {
                    enabled: false,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        control.lock().semantic_error = Some((
            AutomationError::PermissionDenied {
                reason: "target window changed".into(),
            },
            false,
        ));
        let result = h
            .perform_action(
                ActionRequest {
                    turn_token: state.turn_token,
                    target: ActionTarget::Element {
                        handle: state.tree.nodes[0].handle.clone(),
                    },
                    action: UiAction::Click {
                        button: None,
                        count: None,
                    },
                    strategy: ActionStrategy::Auto,
                },
                "turn".into(),
            )
            .await
            .unwrap();
        h.shutdown().await;
        assert_eq!(result.status, ActionStatus::Refused);
        assert!(
            control.lock().inputs.is_empty(),
            "a safety refusal must not emit fallback input"
        );
    }

    #[tokio::test]
    async fn adversarial_synthetic_input_refuses_window_geometry_and_focus_drift() {
        for drift in ["move", "resize", "window", "control", "pixel-control"] {
            let backend = StateFixtureBackend::default();
            let control = backend.control.clone();
            let h = Worker::spawn(move || Box::new(backend.clone()));
            let state = h
                .get_app_state(
                    "adversarial".into(),
                    "turn".into(),
                    AppLocator::DisplayName {
                        display_name: "Notes".into(),
                    },
                    GetAppStateOptions::default(),
                    false,
                    ScreenshotScalingSettings {
                        enabled: false,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            {
                let mut live = control.lock();
                match drift {
                    "move" => live.bounds.x = -1920,
                    "resize" => live.bounds.width = 500,
                    "window" => live.focused_window = 2,
                    "control" | "pixel-control" => live.focused_element = "other-input".into(),
                    _ => unreachable!(),
                }
            }
            let target = if drift == "control" {
                ActionTarget::Element {
                    handle: state.tree.nodes[0].handle.clone(),
                }
            } else {
                ActionTarget::Pixel {
                    target: super::super::session::PixelTarget {
                        session_id: state.session_id.clone(),
                        lineage_id: state.lineage_id.clone(),
                        revision: state.revision,
                        point: Point { x: 100, y: 100 },
                        screenshot_width: state.surface.pixel_width,
                        screenshot_height: state.surface.pixel_height,
                    },
                }
            };
            let action = if drift.ends_with("control") {
                UiAction::TypeText {
                    text: "sentinel".into(),
                }
            } else {
                UiAction::Click {
                    button: None,
                    count: None,
                }
            };
            let result = h
                .perform_action(
                    ActionRequest {
                        turn_token: state.turn_token,
                        target,
                        action,
                        strategy: ActionStrategy::Pixel,
                    },
                    "turn".into(),
                )
                .await
                .unwrap();
            h.shutdown().await;
            assert!(
                matches!(
                    result.status,
                    ActionStatus::Refused | ActionStatus::NotDelivered
                ),
                "{drift}: {result:?}"
            );
            assert!(
                control.lock().inputs.is_empty(),
                "{drift} must not emit input"
            );
        }
    }

    #[tokio::test]
    async fn adversarial_explicit_focus_requires_reobservation_then_allows_targeted_input() {
        let backend = StateFixtureBackend::default();
        let control = backend.control.clone();
        let h = Worker::spawn(move || Box::new(backend.clone()));
        let observe = || {
            h.get_app_state(
                "focus".into(),
                "turn".into(),
                AppLocator::DisplayName {
                    display_name: "Notes".into(),
                },
                GetAppStateOptions::default(),
                false,
                ScreenshotScalingSettings {
                    enabled: false,
                    ..Default::default()
                },
            )
        };
        let state = observe().await.unwrap();
        control.lock().focused_window = 2;
        let request = ActionRequest {
            turn_token: state.turn_token,
            target: ActionTarget::Element {
                handle: state.tree.nodes[0].handle.clone(),
            },
            action: UiAction::Focus,
            strategy: ActionStrategy::Semantic,
        };
        let result = h
            .perform_action(request.clone(), "turn".into())
            .await
            .unwrap();
        assert_eq!(result.status, ActionStatus::Unknown);
        let delivery = result.delivery.as_ref().unwrap();
        assert_eq!(delivery.engine, DeliveryEngine::Native);
        assert_eq!(delivery.disposition, DeliveryDisposition::Unverified);
        assert!(!delivery.replay_allowed);
        assert_eq!(control.lock().focused_window, 1);
        assert!(h.perform_action(request, "turn".into()).await.is_err());
        let fresh = observe().await.unwrap();
        let result = h
            .perform_action(
                ActionRequest {
                    turn_token: fresh.turn_token,
                    target: ActionTarget::Element {
                        handle: fresh.tree.nodes[0].handle.clone(),
                    },
                    action: UiAction::TypeText {
                        text: "owned".into(),
                    },
                    strategy: ActionStrategy::Auto,
                },
                "turn".into(),
            )
            .await
            .unwrap();
        h.shutdown().await;
        assert_eq!(result.method, Some(ActionMethod::Synthetic));
        assert_eq!(control.lock().inputs, vec!["type:owned"]);
    }

    #[tokio::test]
    async fn adversarial_multiclick_stops_after_the_first_click_changes_window() {
        for panic_after_first in [false, true] {
            let backend = StateFixtureBackend::default();
            let control = backend.control.clone();
            let h = Worker::spawn(move || Box::new(backend.clone()));
            let state = h
                .get_app_state(
                    "multi".into(),
                    "turn".into(),
                    AppLocator::DisplayName {
                        display_name: "Notes".into(),
                    },
                    GetAppStateOptions::default(),
                    false,
                    ScreenshotScalingSettings {
                        enabled: false,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            control.lock().interrupt_after_first = true;
            control.lock().panic_after_first = panic_after_first;
            let result = h
                .perform_action(
                    ActionRequest {
                        turn_token: state.turn_token,
                        target: ActionTarget::Element {
                            handle: state.tree.nodes[0].handle.clone(),
                        },
                        action: UiAction::Click {
                            button: None,
                            count: Some(2),
                        },
                        strategy: ActionStrategy::Auto,
                    },
                    "turn".into(),
                )
                .await
                .unwrap();
            h.capabilities()
                .await
                .expect("worker remains available after interrupted action");
            h.shutdown().await;
            assert_eq!(control.lock().inputs.len(), 1);
            assert_eq!(
                result.status,
                ActionStatus::Unknown,
                "partial delivery must never be reported as safely not delivered"
            );
        }
    }

    /// ADR-0290 §7: whenever a stop comes, the receipt says what was sent.
    #[tokio::test]
    async fn a_cancelled_action_says_what_was_sent_whenever_the_stop_comes() {
        let (h, control) = fixture_worker();
        let execution = h.execution_control();
        let call = execution.admit(None, None, false).unwrap();
        let double = UiAction::Click {
            button: None,
            count: Some(2),
        };

        // Behind another call in the queue: nothing was sent.
        let state = look(&h, "queued", GetAppStateOptions::default())
            .await
            .unwrap();
        let (named, _guard) = call.named("queued").unwrap();
        let held = control.lock();
        let before = h.list_apps();
        let action = named.scope(h.perform_action(
            on_root(&state, double.clone(), ActionStrategy::Auto),
            "turn".into(),
        ));
        let stop = async {
            execution.cancel_operation("queued");
            drop(held);
        };
        let (_, queued, ()) = tokio::join!(before, action, stop);
        assert!(matches!(
            queued,
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert!(control.lock().inputs.is_empty());

        // Between its two clicks: one was sent, and it is not called undone.
        let state = look(&h, "halfway", GetAppStateOptions::default())
            .await
            .unwrap();
        let (named, _guard) = call.named("halfway").unwrap();
        control.lock().cancel_after_first = Some((execution.clone(), "halfway".into()));
        let halfway = named
            .scope(h.perform_action(
                on_root(&state, double.clone(), ActionStrategy::Auto),
                "turn".into(),
            ))
            .await
            .unwrap();
        let disposition = |result: ActionResult| result.delivery.unwrap().disposition;
        assert_eq!(halfway.status, ActionStatus::Unknown);
        assert_eq!(disposition(halfway), DeliveryDisposition::Uncertain);
        assert_eq!(control.lock().inputs.len(), 1);

        // After its end: what was sent stays sent.
        let state = look(&h, "done", GetAppStateOptions::default())
            .await
            .unwrap();
        let (named, guard) = call.named("done").unwrap();
        let done = named
            .scope(h.perform_action(on_root(&state, double, ActionStrategy::Auto), "turn".into()))
            .await
            .unwrap();
        drop(guard);
        execution.cancel_operation("done");
        assert_eq!(disposition(done), DeliveryDisposition::Unverified);
        assert_eq!(control.lock().inputs.len(), 3);
        h.shutdown().await;
    }

    #[tokio::test]
    async fn worker_restarts_backend_after_panic_in_a_request() {
        // Use a static counter so the builder closure can hand out a
        // distinguishable platform value on each rebuild — that is how
        // the test proves a fresh backend instance came up after the
        // panic. Atomic so the builder closure stays Fn (callable many
        // times from one thread without mutable closure state).
        static BUILDS: AtomicUsize = AtomicUsize::new(0);
        BUILDS.store(0, Ordering::SeqCst);
        let h = Worker::spawn(|| {
            let n = BUILDS.fetch_add(1, Ordering::SeqCst);
            // Map (0,1,2,3,...) to alternating Platform values so the
            // assertion below can verify each rebuild produced a new
            // backend. We use Unsupported / Macos as the toggle pair to
            // stay inside the existing enum variants.
            let platform = if n == 0 {
                Platform::Unsupported
            } else {
                Platform::Macos
            };
            Box::new(PanickingBackend { platform }) as Box<dyn AutomationBackend>
        });
        // Verify the *first* backend is the Unsupported variant.
        let caps_before = h.capabilities().await.unwrap();
        assert_eq!(caps_before.platform, Platform::Unsupported);
        // Trigger the panic — the receiver should reset the backend
        // (rebuild #2) so the next call lands on a fresh one.
        let err = h.get_focus().await.unwrap_err();
        // The panicked request returns channel-dropped, mapped to Internal.
        assert!(matches!(err, AutomationError::Internal { .. }));
        // After the panic the worker rebuilds; second capabilities call
        // now sees the toggled `Macos` value — proof of the restart.
        let caps_after = h.capabilities().await.unwrap();
        assert_eq!(caps_after.platform, Platform::Macos);
        assert!(
            BUILDS.load(Ordering::SeqCst) >= 2,
            "builder must have rebuilt the backend"
        );
        h.shutdown().await;
    }

    fn frame(width: u32, height: u32) -> Screenshot {
        Screenshot {
            bytes: "original-pixels".into(),
            width,
            height,
            captured_at: 1_700_000_000,
            format: ImageFormat::Png,
            source_width: None,
            source_height: None,
        }
    }

    fn scaling(enabled: bool, max_width: u32, max_height: u32) -> ScreenshotScalingSettings {
        ScreenshotScalingSettings {
            enabled,
            max_width,
            max_height,
        }
    }

    /// A real encoded PNG, because `split_model_frame` decodes and re-encodes.
    fn encoded_frame(width: u32, height: u32) -> Screenshot {
        use base64::Engine as _;
        let image = xcap::image::RgbaImage::from_fn(width, height, |x, y| {
            xcap::image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        });
        let mut out = Vec::new();
        xcap::image::DynamicImage::ImageRgba8(image)
            .write_to(
                &mut std::io::Cursor::new(&mut out),
                xcap::image::ImageFormat::Png,
            )
            .expect("encode");
        Screenshot {
            bytes: base64::engine::general_purpose::STANDARD.encode(&out),
            width,
            height,
            captured_at: 1_700_000_000,
            format: ImageFormat::Png,
            source_width: None,
            source_height: None,
        }
    }

    #[test]
    fn split_model_frame_keeps_one_copy_when_scaling_is_off() {
        let (shown, zoom_source) =
            split_model_frame(Some(encoded_frame(64, 48)), scaling(false, 16, 16)).expect("split");
        assert_eq!(shown.map(|shot| (shot.width, shot.height)), Some((64, 48)));
        // Nothing was dropped, so a second copy would be pure memory.
        assert!(zoom_source.is_none());
    }

    #[test]
    fn split_model_frame_keeps_one_copy_when_the_frame_already_fits() {
        let (shown, zoom_source) =
            split_model_frame(Some(encoded_frame(64, 48)), scaling(true, 1_280, 800))
                .expect("split");
        assert_eq!(shown.map(|shot| (shot.width, shot.height)), Some((64, 48)));
        assert!(zoom_source.is_none());
    }

    #[test]
    fn split_model_frame_shrinks_what_is_shown_and_keeps_the_capture_for_zoom() {
        let (shown, zoom_source) =
            split_model_frame(Some(encoded_frame(200, 100)), scaling(true, 100, 100))
                .expect("split");
        let shown = shown.expect("shown frame");
        assert_eq!((shown.width, shown.height), (100, 50));
        // The renderer's coordinate read-out relies on this stamp to tell the
        // operator what the capture actually was.
        assert_eq!(
            (shown.source_width, shown.source_height),
            (Some(200), Some(100))
        );
        let source = zoom_source.expect("zoom source");
        assert_eq!((source.width, source.height), (200, 100));
    }

    #[test]
    fn split_model_frame_passes_an_absent_frame_straight_through() {
        let (shown, zoom_source) = split_model_frame(None, scaling(true, 100, 100)).expect("split");
        assert!(shown.is_none());
        assert!(zoom_source.is_none());
    }

    #[test]
    fn redact_captured_frame_is_a_pass_through_when_the_setting_is_off() {
        let original = frame(320, 200);
        let out = redact_captured_frame(original.clone(), false).expect("pass through");
        assert_eq!(out.bytes, original.bytes);
    }

    #[test]
    fn redact_captured_frame_blacks_the_pixels_and_keeps_the_geometry() {
        let out = redact_captured_frame(frame(64, 48), true).expect("redacted");
        // Geometry has to survive, because a pixel target is validated against
        // the frame dimensions and would be rejected outright if they moved.
        assert_eq!((out.width, out.height), (64, 48));
        assert_eq!(out.format, ImageFormat::Png);
        assert_eq!(out.captured_at, 1_700_000_000);
        assert_ne!(out.bytes, "original-pixels");

        use base64::Engine as _;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&out.bytes)
            .expect("base64");
        let decoded = xcap::image::load_from_memory(&raw).expect("png").to_rgba8();
        assert_eq!(decoded.dimensions(), (64, 48));
        assert!(
            decoded.pixels().all(|pixel| pixel.0 == [0, 0, 0, 0]),
            "every pixel must be blank, otherwise the redaction leaks"
        );
    }
}
