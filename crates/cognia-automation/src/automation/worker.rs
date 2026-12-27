//! Worker thread that owns the active back-end.
//!
//! Some Request variants and AutomationHandle methods (window_op /
//! subscribe_events / unsubscribe / shutdown) are part of the M1.6 / M2
//! surface and not yet wired through Tauri commands — silenced here rather
//! than gating each one individually.
#![allow(dead_code)]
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
    ActionTargetContext, AutomationBackend, NativeDeliveryError, TargetActionKind,
};
use super::background::{
    denied, Reply, WindowFacts, WindowOp as StrictWindowOp, WindowRequest, WindowScope,
};
use super::host::{self, AppHandle};
use super::permission::ScreenshotScalingSettings;
use super::policy::{self, Decision, HardTargetFacts};
use super::selection::TextSelectionSnapshot;
use super::session::{
    ActionDelivery, ActionEvidence, ActionMethod, ActionPolicyDecision, ActionRequest,
    ActionResult, ActionStatus, ActionStrategy, ActionTarget, AppLocator, CapturedUiState,
    CoordinateSpace, DeliveryDisposition, DeliveryEngine, ElementHandle, ExpandedElements,
    GetAppStateOptions, PreparedAction, SessionError, UiAction, UiSessionManager, UiStateRevision,
    UiSurface, UiTreeNode, UiTreeProjectionKind, ZoomedRegion,
};
use super::types::*;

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
        reply: oneshot::Sender<Result<Vec<super::session::ResolvedApplication>>>,
    },
    ReadTree {
        root: Option<ElementRef>,
        opts: TreeOpts,
        reply: oneshot::Sender<Result<Vec<ElementInfo>>>,
    },
    Find {
        locator: Locator,
        reply: oneshot::Sender<Result<Option<ElementRef>>>,
    },
    Screenshot {
        opts: ScreenshotOpts,
        reply: oneshot::Sender<Result<Screenshot>>,
    },
    CaptureChatCopilotWindow {
        target: ChatCopilotTarget,
        reply: oneshot::Sender<Result<FrontmostWindowCapture>>,
    },
    Click {
        target: ClickTarget,
        opts: ClickOpts,
        reply: oneshot::Sender<Result<()>>,
    },
    TypeText {
        text: String,
        opts: TypeOpts,
        reply: oneshot::Sender<Result<()>>,
    },
    SendKeys {
        chord: KeyChord,
        reply: oneshot::Sender<Result<()>>,
    },
    InvokePattern {
        target: ElementRef,
        pattern: PatternKind,
        args: serde_json::Value,
        reply: oneshot::Sender<Result<serde_json::Value>>,
    },
    WindowOp {
        target: ElementRef,
        op: WindowOp,
        reply: oneshot::Sender<Result<()>>,
    },
    SubscribeEvents {
        filter: EventFilter,
        reply: oneshot::Sender<Result<SubscriptionId>>,
    },
    Unsubscribe {
        sub: SubscriptionId,
        reply: oneshot::Sender<Result<()>>,
    },
    MouseMove {
        point: Point,
        reply: oneshot::Sender<Result<()>>,
    },
    Drag {
        from: Point,
        to: Point,
        opts: DragOpts,
        reply: oneshot::Sender<Result<()>>,
    },
    Scroll {
        target: ScrollTarget,
        opts: ScrollOpts,
        reply: oneshot::Sender<Result<()>>,
    },
    HoldKey {
        chord: KeyChord,
        duration_ms: u32,
        reply: oneshot::Sender<Result<()>>,
    },
    MouseButton {
        button: MouseButton,
        transition: ButtonTransition,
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
        matches!(
            self,
            Self::Click { .. }
                | Self::TypeText { .. }
                | Self::SendKeys { .. }
                | Self::InvokePattern { .. }
                | Self::WindowOp { .. }
                | Self::MouseMove { .. }
                | Self::Drag { .. }
                | Self::Scroll { .. }
                | Self::HoldKey { .. }
                | Self::MouseButton { .. }
                | Self::PerformAction { .. }
        )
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
            Self::Find { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Screenshot { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::CaptureChatCopilotWindow { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Click { reply, .. }
            | Self::TypeText { reply, .. }
            | Self::SendKeys { reply, .. }
            | Self::WindowOp { reply, .. }
            | Self::Unsubscribe { reply, .. }
            | Self::MouseMove { reply, .. }
            | Self::Drag { reply, .. }
            | Self::Scroll { reply, .. }
            | Self::HoldKey { reply, .. }
            | Self::MouseButton { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::InvokePattern { reply, .. } => {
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
                    release_revoked_inputs(&*backend, &worker_execution);
                    #[cfg(target_os = "macos")]
                    session_engine.windows.prune();
                    sessions.forget_sessions(&session_engine.prune_revoked());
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
                release_revoked_inputs(&*backend, &worker_execution);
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
            let _delivery = match admission.enter_delivery() {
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
            let _ = reply.send(backend.list_applications());
        }
        Request::ReadTree { root, opts, reply } => {
            let _ = reply.send(backend.read_tree(root, opts));
        }
        Request::Find { locator, reply } => {
            let _ = reply.send(backend.find(&locator));
        }
        Request::Screenshot { opts, reply } => {
            let _ = reply.send(backend.screenshot(opts));
        }
        Request::CaptureChatCopilotWindow { target, reply } => {
            let _ = reply.send(capture_chat_copilot_window(
                backend,
                std::process::id(),
                target,
            ));
        }
        Request::Click {
            target,
            opts,
            reply,
        } => {
            let _ = reply.send(backend.click(target, opts));
        }
        Request::TypeText { text, opts, reply } => {
            let _ = reply.send(backend.type_text(&text, opts));
        }
        Request::SendKeys { chord, reply } => {
            let _ = reply.send(backend.send_keys(&chord));
        }
        Request::InvokePattern {
            target,
            pattern,
            args,
            reply,
        } => {
            let _ = reply.send(backend.invoke_pattern(target, pattern, args));
        }
        Request::WindowOp { target, op, reply } => {
            let _ = reply.send(backend.window_op(target, op));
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
        Request::MouseMove { point, reply } => {
            let _ = reply.send(backend.mouse_move(point));
        }
        Request::Drag {
            from,
            to,
            opts,
            reply,
        } => {
            let _ = reply.send(backend.drag(from, to, opts));
        }
        Request::Scroll {
            target,
            opts,
            reply,
        } => {
            let _ = reply.send(backend.scroll(target, opts));
        }
        Request::HoldKey {
            chord,
            duration_ms,
            reply,
        } => {
            let _ = reply.send(backend.hold_key(&chord, duration_ms));
        }
        Request::MouseButton {
            button,
            transition,
            reply,
        } => {
            let result = super::execution::checkpoint()
                .and_then(|_| backend.mouse_button(button, transition));
            if let Ok(admission) = super::execution::current() {
                if result.is_ok() {
                    admission
                        .button_delivered(button, matches!(transition, ButtonTransition::Down));
                } else if result
                    .as_ref()
                    .err()
                    .is_some_and(|error| semantic_delivery_error(error.clone()).may_have_delivered)
                {
                    admission.quarantine();
                }
            }
            let _ = reply.send(result);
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
            let result = sessions
                .query_elements(&session_id, &lineage_id, revision, &locator, limit)
                .map_err(map_session_error);
            let _ = reply.send(result);
        }
        Request::ZoomRegion {
            session_id,
            lineage_id,
            revision,
            region,
            reply,
        } => {
            let result = sessions
                .zoom_region(&session_id, &lineage_id, revision, region)
                .map_err(map_session_error);
            let _ = reply.send(result);
        }
        Request::ExpandElement {
            handle,
            continuation_token,
            limit,
            reply,
        } => {
            let result = sessions
                .expand_element(&handle, continuation_token.as_deref(), limit)
                .map_err(map_session_error);
            let _ = reply.send(result);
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

fn release_revoked_inputs(
    backend: &dyn AutomationBackend,
    control: &super::execution::ExecutionControl,
) {
    let buttons = control.cleanup_buttons();
    if buttons.is_empty() {
        return;
    }
    let success = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let mut success = true;
        for button in buttons {
            success &= backend.mouse_button(button, ButtonTransition::Up).is_ok();
        }
        success
    }))
    .unwrap_or(false);
    control.finish_cleanup(success);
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
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    pub focus_bounds: Option<Rect>,
    pub focus_role: Option<String>,
    pub credential_focused: bool,
}

/// Pin the frontmost window as the chat copilot's target. Refuses Cognia's
/// own windows here so the user is never asked to approve capturing Cognia.
pub fn resolve_chat_copilot_target(
    focus: &ElementInfo,
    self_pid: u32,
    credential_focused: bool,
) -> Result<ChatCopilotTarget> {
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
    Ok(ChatCopilotTarget {
        process_id,
        process_name: focus.process_name.clone(),
        window_title: focus.window_title.clone(),
        focus_bounds: focus.bounding_rect,
        focus_role: focus.control_type.clone(),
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
    let capture = backend.screenshot_application(&app, None, ScreenshotOpts::default())?;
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
    let app = backend.resolve_application(&locator, options.allow_launch)?;
    let mut roots = if engine.uses_candidate() {
        vec![backend.application_window_binding(&app)?]
    } else {
        backend.read_application_tree(
            &app,
            TreeOpts {
                max_depth: options.max_depth,
                cache_props: None,
            },
        )?
    };
    let window_title = roots
        .first()
        .and_then(|root| root.window_title.as_deref())
        .or_else(|| roots.first().and_then(|root| root.name.as_deref()));
    match policy::evaluate_hard_target(HardTargetFacts {
        bundle_id: app.bundle_id.as_deref(),
        process_name: Some(app.display_name.as_str()),
        window_title,
        // A URL observed from the globally focused app is not evidence about
        // this app-scoped session. Target-app URL extraction is performed by
        // the AX tree collector when it can prove ownership.
        target_url: None,
    }) {
        Decision::Allow => {}
        Decision::Deny { reason } => {
            return Err(AutomationError::PermissionDenied { reason });
        }
    }

    let application_screenshot =
        Some(backend.screenshot_application(&app, roots.first(), ScreenshotOpts::default())?);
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
    let mut complete = true;
    if engine.uses_candidate() {
        let window = application_screenshot
            .as_ref()
            .and_then(|capture| capture.window_id)
            .ok_or(AutomationError::StaleElement)?;
        let observed =
            engine.observe(&session_id, &app, window, options.max_depth.unwrap_or(10))?;
        roots = observed.0;
        complete = observed.1;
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
        )?;
        sessions.publish_engine_metadata(&mut state, complete);
    }
    Ok(state)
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

fn map_session_error(error: SessionError) -> AutomationError {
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
    let prepared = sessions
        .prepare_action(&request, turn_binding)
        .map_err(map_session_error)?;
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

    if engine.uses_candidate() {
        return perform_candidate_action(backend, engine, prepared, &request, started);
    }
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
    let verification = backend.read_post_action_tree(&prepared.state.app);
    let (status, after_revision, mut evidence) = match verification {
        Ok(roots) => {
            let state = sessions
                .record_state(CapturedUiState {
                    session_id: prepared.state.session_id.clone(),
                    turn_binding: prepared.turn_binding.clone(),
                    app: prepared.state.app.clone(),
                    input_focus: None,
                    surface: prepared.state.surface.clone(),
                    // The post-action revision carries no frame, so there is
                    // nothing for `zoom` to crop until the caller re-reads.
                    screenshot: None,
                    zoom_source: None,
                    roots,
                    captured_at: unix_time_millis(),
                    max_nodes: match prepared.state.projection {
                        UiTreeProjectionKind::Model => super::session::MODEL_TREE_MAX_NODES,
                        UiTreeProjectionKind::Inspector => super::session::INSPECTOR_TREE_MAX_NODES,
                    },
                    projection: prepared.state.projection,
                })
                .map_err(map_session_error)?;
            let changed = state.diff.as_ref().is_some_and(|diff| {
                !diff.added.is_empty() || !diff.removed.is_empty() || !diff.updated.is_empty()
            });
            (
                // A tree change establishes observation, not the action's effect.
                ActionStatus::Unknown,
                Some(state.revision),
                vec![
                    ActionEvidence {
                        kind: "backendAccepted".into(),
                        message: "the native backend accepted the action".into(),
                        revision: Some(before_revision),
                    },
                    ActionEvidence {
                        kind: if changed {
                            "treeChanged".into()
                        } else {
                            "treeUnchanged".into()
                        },
                        message: "observed application state once after dispatch".into(),
                        revision: Some(state.revision),
                    },
                ],
            )
        }
        Err(error) => (
            ActionStatus::Unknown,
            None,
            vec![ActionEvidence {
                kind: "verificationError".into(),
                message: error.to_string(),
                revision: None,
            }],
        ),
    };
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
        status,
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
        let focus_before = backend
            .get_focus()?
            .process_id
            .ok_or(AutomationError::StaleElement)?;
        super::execution::checkpoint()?;
        let (delivery, reason) = engine.perform(&prepared, &request.action);
        let activated_background_target = focus_before != target_pid
            && backend.get_focus().ok().and_then(|focus| focus.process_id) == Some(target_pid);
        if activated_background_target {
            super::execution::current()?.quarantine();
            (
                Delivery::Uncertain,
                Some("backgroundTargetActivated"),
                Some(ActionMethod::Ax),
            )
        } else {
            (delivery, reason, Some(ActionMethod::Ax))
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

#[cfg(test)]
fn capture_app_state(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    request: AppStateRequest,
) -> Result<UiStateRevision> {
    let mut engine = super::session_engine::SessionEngine::new(Arc::new(
        super::session_engine::EngineHost::new(None, false),
    ));
    capture_app_state_with_engine(backend, sessions, request, &mut engine)
}

#[cfg(test)]
fn perform_session_action(
    backend: &dyn AutomationBackend,
    sessions: &mut UiSessionManager,
    request: ActionRequest,
    turn_binding: &str,
) -> Result<ActionResult> {
    let mut engine = super::session_engine::SessionEngine::new(Arc::new(
        super::session_engine::EngineHost::new(None, false),
    ));
    perform_session_action_with_engine(backend, sessions, request, turn_binding, &mut engine)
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
        backend
            .focus_action_target(&target)
            .map_err(|error| NativeDeliveryError {
                error,
                may_have_delivered: true,
            })?;
        return Ok(ActionMethod::Ax);
    }
    match request.strategy {
        ActionStrategy::Semantic => {
            deliver_semantic(backend, prepared, &request.action).map_err(semantic_delivery_error)
        }
        ActionStrategy::Pixel => deliver_synthetic(backend, prepared, request),
        ActionStrategy::Auto => match deliver_semantic(backend, prepared, &request.action) {
            Ok(method) => Ok(method),
            Err(AutomationError::UnsupportedPlatform) if pixel_fallback_is_fresh(prepared) => {
                deliver_synthetic(backend, prepared, request)
            }
            Err(error) => Err(semantic_delivery_error(error)),
        },
    }
}

fn semantic_delivery_error(error: AutomationError) -> NativeDeliveryError {
    let may_have_delivered = matches!(
        error,
        AutomationError::BackendError { .. } | AutomationError::Internal { .. }
    );
    NativeDeliveryError {
        error,
        may_have_delivered,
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
                .map(rect_center)
        }),
    })
}

fn deliver_semantic(
    backend: &dyn AutomationBackend,
    prepared: &PreparedAction,
    action: &UiAction,
) -> Result<ActionMethod> {
    if matches!(
        action,
        UiAction::TypeText { .. } | UiAction::PressKey { .. } | UiAction::Drag { .. }
    ) {
        return Err(AutomationError::UnsupportedPlatform);
    }
    let element = prepared
        .element
        .as_ref()
        .ok_or(AutomationError::UnsupportedPlatform)?;
    let element_ref = element.element_ref.clone();
    backend.validate_action_target(
        &action_target_context(prepared)?,
        TargetActionKind::Semantic,
    )?;
    match action {
        UiAction::Focus => return Err(AutomationError::UnsupportedPlatform),
        UiAction::Click { button, count } => backend.click(
            ClickTarget::Element { element_ref },
            ClickOpts {
                button: *button,
                count: *count,
                use_native: Some(true),
                native_only: true,
                ..ClickOpts::default()
            },
        )?,
        UiAction::Scroll { opts } => backend.semantic_scroll(element_ref, *opts)?,
        UiAction::SetValue { value } => {
            backend.invoke_pattern(element_ref, PatternKind::Value, json!({ "value": value }))?;
        }
        UiAction::SelectText { start, end } => {
            if start > end {
                return Err(AutomationError::BackendError {
                    message: "selection start must not exceed end".into(),
                });
            }
            backend.invoke_pattern(
                element_ref,
                PatternKind::Text,
                json!({ "start": start, "end": end }),
            )?;
        }
        UiAction::SecondaryAction { name } => {
            let pattern =
                secondary_pattern(name).ok_or_else(|| AutomationError::PermissionDenied {
                    reason: format!("secondary action {name:?} was not exposed by the contract"),
                })?;
            backend.invoke_pattern(element_ref, pattern, serde_json::Value::Null)?;
        }
        UiAction::Drag { .. } | UiAction::PressKey { .. } | UiAction::TypeText { .. } => {
            return Err(AutomationError::UnsupportedPlatform);
        }
    }
    Ok(ActionMethod::Ax)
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

fn secondary_pattern(name: &str) -> Option<PatternKind> {
    match name {
        "invoke" => Some(PatternKind::Invoke),
        "toggle" => Some(PatternKind::Toggle),
        "selectionItem" => Some(PatternKind::SelectionItem),
        "expandCollapse" => Some(PatternKind::ExpandCollapse),
        "scrollItem" => Some(PatternKind::ScrollItem),
        _ => None,
    }
}

fn rect_center(rect: Rect) -> Point {
    Point {
        x: rect.x.saturating_add(rect.width / 2),
        y: rect.y.saturating_add(rect.height / 2),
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

    pub async fn list_apps(&self) -> Result<Vec<super::session::ResolvedApplication>> {
        round_trip(self, |reply| Request::ListApps { reply }).await
    }

    pub async fn read_tree(
        &self,
        root: Option<ElementRef>,
        opts: TreeOpts,
    ) -> Result<Vec<ElementInfo>> {
        round_trip(self, |reply| Request::ReadTree { root, opts, reply }).await
    }

    pub async fn find(&self, locator: Locator) -> Result<Option<ElementRef>> {
        round_trip(self, |reply| Request::Find { locator, reply }).await
    }

    pub async fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        round_trip(self, |reply| Request::Screenshot { opts, reply }).await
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

    pub async fn click(&self, target: ClickTarget, opts: ClickOpts) -> Result<()> {
        round_trip(self, |reply| Request::Click {
            target,
            opts,
            reply,
        })
        .await
    }

    pub async fn type_text(&self, text: String, opts: TypeOpts) -> Result<()> {
        round_trip(self, |reply| Request::TypeText { text, opts, reply }).await
    }

    pub async fn send_keys(&self, chord: KeyChord) -> Result<()> {
        round_trip(self, |reply| Request::SendKeys { chord, reply }).await
    }

    pub async fn invoke_pattern(
        &self,
        target: ElementRef,
        pattern: PatternKind,
        args: serde_json::Value,
    ) -> Result<serde_json::Value> {
        round_trip(self, |reply| Request::InvokePattern {
            target,
            pattern,
            args,
            reply,
        })
        .await
    }

    pub async fn window_op(&self, target: ElementRef, op: WindowOp) -> Result<()> {
        round_trip(self, |reply| Request::WindowOp { target, op, reply }).await
    }

    pub async fn subscribe_events(&self, filter: EventFilter) -> Result<SubscriptionId> {
        round_trip(self, |reply| Request::SubscribeEvents { filter, reply }).await
    }

    pub async fn unsubscribe(&self, sub: SubscriptionId) -> Result<()> {
        round_trip(self, |reply| Request::Unsubscribe { sub, reply }).await
    }

    pub async fn mouse_move(&self, point: Point) -> Result<()> {
        round_trip(self, |reply| Request::MouseMove { point, reply }).await
    }

    pub async fn drag(&self, from: Point, to: Point, opts: DragOpts) -> Result<()> {
        round_trip(self, |reply| Request::Drag {
            from,
            to,
            opts,
            reply,
        })
        .await
    }

    pub async fn scroll(&self, target: ScrollTarget, opts: ScrollOpts) -> Result<()> {
        round_trip(self, |reply| Request::Scroll {
            target,
            opts,
            reply,
        })
        .await
    }

    pub async fn hold_key(&self, chord: KeyChord, duration_ms: u32) -> Result<()> {
        round_trip(self, |reply| Request::HoldKey {
            chord,
            duration_ms,
            reply,
        })
        .await
    }

    pub async fn mouse_button(
        &self,
        button: MouseButton,
        transition: ButtonTransition,
    ) -> Result<()> {
        round_trip(self, |reply| Request::MouseButton {
            button,
            transition,
            reply,
        })
        .await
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
mod tests {
    use super::*;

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
        typed: usize,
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
        fn read_tree(&self, _r: Option<ElementRef>, _o: TreeOpts) -> Result<Vec<ElementInfo>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn find(&self, _l: &Locator) -> Result<Option<ElementRef>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn screenshot(&self, _o: ScreenshotOpts) -> Result<Screenshot> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn click(&self, _t: ClickTarget, _o: ClickOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn type_text(&self, _text: &str, _o: TypeOpts) -> Result<()> {
            self.0.lock().typed += 1;
            Ok(())
        }
        fn send_keys(&self, _c: &KeyChord) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn invoke_pattern(
            &self,
            _t: ElementRef,
            _p: PatternKind,
            _a: serde_json::Value,
        ) -> Result<serde_json::Value> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn window_op(&self, _t: ElementRef, _o: WindowOp) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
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
        fn mouse_move(&self, _p: Point) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn drag(&self, _f: Point, _t: Point, _o: DragOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn scroll(&self, _t: ScrollTarget, _o: ScrollOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn hold_key(&self, _c: &KeyChord, _d: u32) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_button(&self, _b: MouseButton, _t: ButtonTransition) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn cursor_position(&self) -> Result<Point> {
            Ok(Point { x: 3, y: 4 })
        }
        fn pick_at_point(&self, _p: Point) -> Result<ElementInfo> {
            Err(AutomationError::UnsupportedPlatform)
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
        assert!(h.type_text("x".into(), TypeOpts::default()).await.is_err());
        // Even a request carrying the observer's own admission cannot type.
        let typed = observe(&h, |reply| Request::TypeText {
            text: "x".into(),
            opts: TypeOpts::default(),
            reply,
        })
        .await;
        assert!(matches!(
            typed,
            Err(AutomationError::PermissionDenied { .. })
        ));

        // Release needs no admission either, and is done once it is queued.
        h.release_selection_events(subscription);
        h.capabilities().await.unwrap();
        let log = log.lock();
        assert_eq!((log.typed, log.subscribed.len()), (0, 1));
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
            app: &crate::automation::session::ResolvedApplication,
            _hint: Option<&ElementInfo>,
            _opts: ScreenshotOpts,
        ) -> Result<crate::automation::backend::ApplicationScreenshot> {
            // The capture targets the pinned app, which need not be the one
            // this fake reports as focused.
            let _ = app;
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
        fn read_tree(&self, _r: Option<ElementRef>, _o: TreeOpts) -> Result<Vec<ElementInfo>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn find(&self, _l: &Locator) -> Result<Option<ElementRef>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn screenshot(&self, _o: ScreenshotOpts) -> Result<Screenshot> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn click(&self, _t: ClickTarget, _o: ClickOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn type_text(&self, _text: &str, _o: TypeOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn send_keys(&self, _c: &KeyChord) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn invoke_pattern(
            &self,
            _t: ElementRef,
            _p: PatternKind,
            _a: serde_json::Value,
        ) -> Result<serde_json::Value> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn window_op(&self, _t: ElementRef, _o: WindowOp) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn subscribe_events(&self, _f: EventFilter) -> Result<SubscriptionId> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn unsubscribe(&self, _s: SubscriptionId) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_move(&self, _p: Point) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn drag(&self, _f: Point, _t: Point, _o: DragOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn scroll(&self, _t: ScrollTarget, _o: ScrollOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn hold_key(&self, _c: &KeyChord, _d: u32) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_button(&self, _b: MouseButton, _t: ButtonTransition) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn cursor_position(&self) -> Result<Point> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn pick_at_point(&self, _p: Point) -> Result<ElementInfo> {
            Err(AutomationError::UnsupportedPlatform)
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
        }
    }

    fn pinned(
        backend: &ChatAppBackend,
        self_pid: u32,
        credential: bool,
    ) -> Result<ChatCopilotTarget> {
        resolve_chat_copilot_target(&backend.get_focus().unwrap(), self_pid, credential)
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
        let now_focused_on_cognia = ChatAppBackend {
            pid: 7,
            name: "Cognia".into(),
            bundle: "com.cognia.desktop".into(),
        };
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
        let backend = chat_app(4242, "WeChat", "com.tencent.xinWeChat");
        let mut focus = backend.get_focus().unwrap();
        focus.process_id = None;
        assert!(matches!(
            resolve_chat_copilot_target(&focus, 1, false).unwrap_err(),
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
                monitors: vec![],
            }
        }
        fn get_focus(&self) -> Result<ElementInfo> {
            panic!("intentional backend panic for restart test");
        }
        fn read_tree(&self, _r: Option<ElementRef>, _o: TreeOpts) -> Result<Vec<ElementInfo>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn find(&self, _l: &Locator) -> Result<Option<ElementRef>> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn screenshot(&self, _o: ScreenshotOpts) -> Result<Screenshot> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn click(&self, _t: ClickTarget, _o: ClickOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn type_text(&self, _text: &str, _o: TypeOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn send_keys(&self, _c: &KeyChord) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn invoke_pattern(
            &self,
            _t: ElementRef,
            _p: PatternKind,
            _a: serde_json::Value,
        ) -> Result<serde_json::Value> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn window_op(&self, _t: ElementRef, _o: WindowOp) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn subscribe_events(&self, _f: EventFilter) -> Result<SubscriptionId> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn unsubscribe(&self, _s: SubscriptionId) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_move(&self, _p: Point) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn drag(&self, _f: Point, _t: Point, _o: DragOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn scroll(&self, _t: ScrollTarget, _o: ScrollOpts) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn hold_key(&self, _c: &KeyChord, _d: u32) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_button(&self, _b: MouseButton, _t: ButtonTransition) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn cursor_position(&self) -> Result<Point> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn pick_at_point(&self, _p: Point) -> Result<ElementInfo> {
            Err(AutomationError::UnsupportedPlatform)
        }
    }

    struct FixtureControl {
        tree_reads: usize,
        post_action_reads: usize,
        bounds: Rect,
        focused_window: u64,
        focused_element: String,
        deny_semantic: bool,
        interrupt_after_first: bool,
        panic_after_first: bool,
        inputs: Vec<String>,
    }

    impl Default for FixtureControl {
        fn default() -> Self {
            Self {
                tree_reads: 0,
                post_action_reads: 0,
                bounds: Rect {
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 600,
                },
                focused_window: 1,
                focused_element: "notes-window".into(),
                deny_semantic: false,
                interrupt_after_first: false,
                panic_after_first: false,
                inputs: Vec::new(),
            }
        }
    }

    #[derive(Clone, Default)]
    struct StateFixtureBackend {
        control: Arc<parking_lot::Mutex<FixtureControl>>,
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
                    UiAction::TypeText { text } => self.type_text(text, TypeOpts::default()),
                    UiAction::PressKey { chord } => self.send_keys(chord),
                    UiAction::Click { button, count } => {
                        let point = target.point.ok_or(AutomationError::StaleElement)?;
                        for _ in 0..count.unwrap_or(1) {
                            self.validate_action_target(target, kind)?;
                            emitted = true;
                            self.click(
                                ClickTarget::Point {
                                    x: point.x,
                                    y: point.y,
                                },
                                ClickOpts {
                                    button: *button,
                                    ..Default::default()
                                },
                            )?;
                            let mut live = self.control.lock();
                            if live.interrupt_after_first {
                                live.focused_window = 2;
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

        fn focus_action_target(&self, target: &ActionTargetContext<'_>) -> Result<()> {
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

        fn capabilities(&self) -> Capabilities {
            Capabilities {
                operations: OperationCapabilities::default(),
                platform: Platform::Macos,
                has_uia: false,
                has_input_sim: true,
                has_screenshot: true,
                has_events: true,
                has_a11y_tree: true,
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
            opts: TreeOpts,
        ) -> Result<Vec<ElementInfo>> {
            assert_eq!(app.process_id, 42);
            self.control.lock().tree_reads += 1;
            self.read_tree(None, opts)
        }
        fn read_post_action_tree(
            &self,
            app: &crate::automation::session::ResolvedApplication,
        ) -> Result<Vec<ElementInfo>> {
            self.control.lock().post_action_reads += 1;
            self.read_application_tree(app, TreeOpts::default())
        }
        fn screenshot_application(
            &self,
            app: &crate::automation::session::ResolvedApplication,
            _hint: Option<&ElementInfo>,
            opts: ScreenshotOpts,
        ) -> Result<crate::automation::backend::ApplicationScreenshot> {
            assert_eq!(app.process_id, 42);
            Ok(crate::automation::backend::ApplicationScreenshot {
                screenshot: self.screenshot(opts)?,
                window_id: Some(1),
                display_id: Some("main".into()),
                logical_bounds: self.get_focus()?.bounding_rect.unwrap(),
                scale_factor: 2.0,
            })
        }
        fn find(&self, _l: &Locator) -> Result<Option<ElementRef>> {
            Ok(None)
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
        fn click(&self, target: ClickTarget, opts: ClickOpts) -> Result<()> {
            let mut control = self.control.lock();
            if matches!(target, ClickTarget::Element { .. }) && control.deny_semantic {
                return Err(AutomationError::PermissionDenied {
                    reason: "target window changed".into(),
                });
            }
            if matches!(target, ClickTarget::Element { .. })
                && opts.native_only
                && !super::super::platform::shared::pointer::native_click_eligible(&opts)
            {
                return Err(AutomationError::UnsupportedPlatform);
            }
            control.inputs.push(format!("click:{target:?}"));
            Ok(())
        }
        fn type_text(&self, text: &str, _o: TypeOpts) -> Result<()> {
            self.control.lock().inputs.push(format!("type:{text}"));
            Ok(())
        }
        fn send_keys(&self, _c: &KeyChord) -> Result<()> {
            self.control.lock().inputs.push("keys".into());
            Ok(())
        }
        fn invoke_pattern(
            &self,
            _t: ElementRef,
            _p: PatternKind,
            _a: serde_json::Value,
        ) -> Result<serde_json::Value> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn window_op(&self, _t: ElementRef, _o: WindowOp) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn subscribe_events(&self, _f: EventFilter) -> Result<SubscriptionId> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn unsubscribe(&self, _s: SubscriptionId) -> Result<()> {
            Err(AutomationError::UnsupportedPlatform)
        }
        fn mouse_move(&self, _p: Point) -> Result<()> {
            Ok(())
        }
        fn drag(&self, _f: Point, _t: Point, _o: DragOpts) -> Result<()> {
            Ok(())
        }
        fn scroll(&self, _t: ScrollTarget, _o: ScrollOpts) -> Result<()> {
            Ok(())
        }
        fn hold_key(&self, _c: &KeyChord, _d: u32) -> Result<()> {
            Ok(())
        }
        fn mouse_button(&self, _b: MouseButton, _t: ButtonTransition) -> Result<()> {
            Ok(())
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
        assert_eq!(control.lock().post_action_reads, 1);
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
        control.lock().deny_semantic = true;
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
