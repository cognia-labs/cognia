//! Tauri commands exposed to the renderer for the automation subsystem.
//!
//! Each command follows the same skeleton:
//!
//!   1. Build a `Call` describing what's being requested.
//!   2. Run `PermissionGate::evaluate`.
//!   3. If `Deny`, record the audit row + return the error.
//!   4. If `RequireConsent`, emit a `automation:consent-request` event and
//!      block on a renderer-side reply (M2 wiring; for M1 we return
//!      `UserDeclined` so the call always lands somewhere visible).
//!   5. If `Allow`, dispatch to the worker, record audit row, return.
//!
//! The audit ring is non-authoritative; the renderer mirrors `automation:event`
//! into the Dexie `automationAuditLog` table.

// The command shells compile only with `tauri-host`; without it the helpers
// and imports that exist for them are unused (ADR-0196).
#![cfg_attr(
    not(feature = "tauri-host"),
    allow(dead_code, unused_imports, unused_macros)
)]

#[cfg(windows)]
use cognia_core::process_probe::background_command;
use std::time::Instant;

use serde::Deserialize;
#[cfg(feature = "tauri-host")]
use tauri::State;

use super::audit::{AuditEntry, AuditRing, Decision as AuditDecision};
use super::consent::ConsentBroker;
use super::dispatcher;
use super::execution::OnlyWindow;
use super::host::{self, AppHandle};
use super::input_monitor::InputMonitor;
use super::permission::{PermissionGate, Surface, TargetMeta, Tier};
use super::policy::{Policy, PolicyState};
use super::session::{
    ActionRequest, ActionResult, AppLocator, ElementHandle, ExpandedElements, GetAppStateOptions,
    UiStateRevision, UiTreeNode,
};
use super::types::*;
use super::virtual_display::{self, VirtualDisplayController, VirtualDisplayHealth};
use super::worker::AutomationHandle;

#[cfg(feature = "tauri-host")]
pub mod dictation;
mod window;
#[cfg(feature = "tauri-host")]
pub use window::*;

/// Bundled state that every automation command pulls from `tauri::State`.
pub struct AutomationState {
    pub handle: AutomationHandle,
    pub gate: PermissionGate,
    pub audit: AuditRing,
    /// Per-call HITL consent broker — used when the active tier resolves to
    /// `PerCall` and the action is a driving call. The broker emits Tauri
    /// events that the renderer-side overlay listens to, and resolves the
    /// pending `oneshot::Receiver` via the `automation_consent_respond`
    /// command.
    pub consent: ConsentBroker,
    /// Local IPC delivery identities are separate from approval/session trust.
    pub invocations: super::invocation::InvocationHistory,
    /// ADR-0028 / T5 — per-action policy applied AFTER the permission
    /// gate resolves Allow for a `ComputerUse` surface call. Empty policy
    /// (the default) is a fast-path no-op so installs that never edit
    /// the policy pay zero overhead.
    pub policy: PolicyState,
    /// Screen-off Computer Use — owns the bundled virtual-display lifecycle.
    /// `arm()`-ed by the plugin before a screen-off `computer` action;
    /// `force_release()`-ed by the kill switch / session close.
    pub virtual_display: VirtualDisplayController,
    /// ADR-0020 remote-target — registry of running cua desktop sandboxes.
    /// `cua_route::*` resolves a live `CuaRemoteClient` from here when a
    /// `CallContext` carries a remote sandbox connection id.
    pub cua: crate::cua_sandbox::CuaSandboxRegistry,
    /// Skill recorder — owns the active record-and-replay session (global input
    /// hook + observation drain). Reuses `handle` for screenshots / element
    /// picks. Idle (`None` session) by default; zero cost when unused.
    pub recorder: super::record::session::RecorderState,
    /// One passive OS input hook shared by everything that watches the input.
    pub input_monitor: InputMonitor,
    /// Lets a person take the desktop back from a task by using it.
    pub takeover: super::takeover::Takeover,
    /// Live plugin registry seam — answers "is plugin X installed, enabled, and
    /// what did the user grant it?" for any plugin id.
    ///
    /// It lives on `AutomationState` rather than on `RecorderState` because two
    /// unrelated surfaces need it: the skill recorder (`native:input` /
    /// `native:screen` / `media:image:write`) and `sandbox_exec`
    /// (`native:filesystem` / `native:process`). The trait itself still lives
    /// under `record::plugin_facts` — where it was first introduced — but it was
    /// never recorder-specific.
    ///
    /// `cognia-automation` deliberately does not depend on
    /// `cognia-plugin-runtime`, so `src-tauri` registers the real source at
    /// boot. The default fails closed: `NoPluginFacts` reports "not installed",
    /// which denies rather than waving grants through unchecked.
    plugin_facts: std::sync::Arc<
        parking_lot::Mutex<std::sync::Arc<dyn super::record::plugin_facts::PluginFactsSource>>,
    >,
    /// Last frame each app session showed a model, so `get_app_state` can
    /// withhold a byte-identical repeat when the operator asked it to
    /// (Settings → Automation → Behavior → "Skip unchanged screenshots").
    pub screenshot_dedup: super::screenshot_dedup::ScreenshotDedup,
    /// Held while the engine is switched on, off or stopped, so that the gate
    /// and the execution fence never end up on different sides.
    pub(crate) switch: parking_lot::Mutex<()>,
    /// How often automation was stopped or turned off since the app started.
    pub(crate) halts: std::sync::atomic::AtomicU64,
    pub(crate) settings_file: super::persist::StateFile,
    pub(crate) policy_file: super::persist::StateFile,
}

impl AutomationState {
    pub fn new(
        handle: AutomationHandle,
        gate: PermissionGate,
        audit: AuditRing,
        consent: ConsentBroker,
        policy: PolicyState,
        virtual_display: VirtualDisplayController,
        cua: crate::cua_sandbox::CuaSandboxRegistry,
    ) -> Self {
        Self {
            handle,
            gate,
            audit,
            consent,
            invocations: super::invocation::InvocationHistory::default(),
            policy,
            virtual_display,
            cua,
            recorder: super::record::session::RecorderState::default(),
            input_monitor: InputMonitor::default(),
            takeover: super::takeover::Takeover::default(),
            plugin_facts: std::sync::Arc::new(parking_lot::Mutex::new(std::sync::Arc::new(
                super::record::plugin_facts::NoPluginFacts,
            ))),
            screenshot_dedup: super::screenshot_dedup::ScreenshotDedup::default(),
            switch: parking_lot::Mutex::new(()),
            halts: std::sync::atomic::AtomicU64::new(0),
            settings_file: super::persist::StateFile::settings(),
            policy_file: super::persist::StateFile::policy(),
        }
    }

    pub fn set_plugin_facts(
        &self,
        source: std::sync::Arc<dyn super::record::plugin_facts::PluginFactsSource>,
    ) {
        *self.plugin_facts.lock() = source;
    }

    pub fn plugin_facts(
        &self,
    ) -> std::sync::Arc<dyn super::record::plugin_facts::PluginFactsSource> {
        self.plugin_facts.lock().clone()
    }
}

/// Mirror of `AuditDecision` for the wire — uses the same SCREAMING_SNAKE_CASE
/// reason tagging as `AutomationError` so the renderer can deserialize either.
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Convert an `AutomationError` into a String for the Tauri Result. Tauri
/// requires `Result<T, E: Serialize>`; serializing the enum directly is
/// preferable but the existing codebase returns String for compatibility.
/// We serialize as JSON so the TS side can `JSON.parse` to recover the tag.
pub fn err_to_string(err: &AutomationError) -> String {
    serde_json::to_string(err).unwrap_or_else(|_| format!("{err}"))
}

/// Common path: turn a `Decision::Deny` into the recorded audit + final
/// stringified error. Returns the AuditEntry for emit.
pub(crate) fn record_deny(
    audit: &AuditRing,
    command: &str,
    surface: Surface,
    plugin_id: Option<&str>,
    target: &TargetMeta,
    err: &AutomationError,
    started: Instant,
) -> AuditEntry {
    audit.record(AuditEntry {
        id: String::new(),
        ts: now_ms(),
        surface,
        plugin_id: plugin_id.map(|s| s.to_string()),
        command: command.to_string(),
        process_name: target.process_name.clone(),
        window_title: target.window_title.clone(),
        decision: AuditDecision::Deny,
        reason: Some(format!("{err}")),
        duration_ms: started.elapsed().as_millis() as u64,
        error: Some(err_to_string(err)),
        action: None,
    })
}

pub(crate) fn emit_audit(app: &AppHandle, entry: &AuditEntry) {
    if let Err(err) = host::emit(app, "automation:event", entry) {
        log::warn!("automation:event emit failed: {err}");
    }
}

/// Optional payload every command accepts to identify the calling surface.
/// The TS client wraps this around every invoke. We default to `Workflow`
/// when absent so an accidentally-untagged call doesn't elevate privileges.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallContext {
    #[serde(default)]
    pub surface: Option<Surface>,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub process_name: Option<String>,
    #[serde(default)]
    pub window_title: Option<String>,
    /// ADR-0028 / T5 — best-effort URL for browser-driving actions. The
    /// renderer supplies this when the active target is a browser tab so
    /// the per-action policy's `allowed_url_patterns` can fire.
    #[serde(default)]
    pub target_url: Option<String>,
    /// ADR-0028 / T5 — pixel x for coordinate-based actions (click /
    /// drag / mouse_move). Used to evaluate `forbidden_screen_regions`.
    #[serde(default)]
    pub click_x: Option<i32>,
    /// ADR-0028 / T5 — pixel y for coordinate-based actions.
    #[serde(default)]
    pub click_y: Option<i32>,
    /// ADR-0020 W1 — per-call tier upgrade originating from
    /// `Character.computerUseSettings.requireConsent`. When `Some(PerCall)`,
    /// the dispatcher upgrades a gate `Allow` for a driving call to
    /// `RequireConsent` so the operator is prompted on every action
    /// regardless of the persisted surface tier. Other variants are
    /// honoured by `permission::maybe_upgrade_to_consent` (today only
    /// `PerCall` actually moves the dial; `None` / others pass through).
    #[serde(default)]
    pub force_tier: Option<Tier>,
    /// ADR-0020 remote-target — when set, the action runs against the cua
    /// sandbox with this connection id instead of the local host. Empty /
    /// absent = local. Resolved per-session from `computerUseTarget`
    /// (`lib/automation/sandbox-target.ts`).
    #[serde(default)]
    pub sandbox_connection_id: Option<String>,
    /// Renderer-supplied chat session tag. The TS client has always sent this
    /// (`lib/automation/client.ts` `CallContext.sessionKey`); it used to be
    /// dropped on the floor here. Forwarded into `GateContext` so a
    /// time-boxed consent grant is scoped to one conversation.
    #[serde(default)]
    pub session_key: Option<String>,
    /// Renderer-supplied character tag, with the same trust level as
    /// session_key. A matching Host delegation is still required per operation.
    #[serde(default)]
    pub character_id: Option<String>,
    /// Authenticated model message / workflow-step identifier. Canonical
    /// app-session tokens are bound to this value in addition to the chat
    /// session and AX revision.
    #[serde(default)]
    pub turn_key: Option<String>,
    /// The character works in screen-off mode (`computerUseSettings
    /// .screenOffMode`): look and act on the virtual display, never on the
    /// physical screen.
    #[serde(default)]
    pub screen_off_mode: bool,
    /// Name the caller gives this one call, so that `desktop_cancel_operation`
    /// can stop it without ending the run it belongs to.
    #[serde(default)]
    pub operation_id: Option<String>,
    /// The window the person chose for this work. The call reads and uses that
    /// window alone, and the person takes the desktop back by using it.
    #[serde(default)]
    pub only_window: Option<OnlyWindow>,
}

/// What a call can do inside one window. Every other command looks at or acts
/// on the desktop as a whole.
const ACTING_COMMAND: &str = "perform_action";
const WINDOW_COMMANDS: [&str; 6] = [
    "list_apps",
    "get_app_state",
    "query_elements",
    "zoom",
    "expand_element",
    ACTING_COMMAND,
];

impl CallContext {
    #[cfg(any(feature = "tauri-host", test))]
    fn require_local_target(&self) -> Result<()> {
        if self.remote_connection_id().is_some() {
            Err(AutomationError::UnsupportedPlatform)
        } else {
            Ok(())
        }
    }
    fn surface(&self) -> Surface {
        self.surface.unwrap_or(Surface::Workflow)
    }

    fn gate_context(&self) -> dispatcher::GateContext {
        dispatcher::GateContext {
            plugin_id: self.plugin_id.clone(),
            process_name: self.process_name.clone(),
            window_title: self.window_title.clone(),
            target_url: self.target_url.clone(),
            click_x: self.click_x,
            click_y: self.click_y,
            force_tier: self.force_tier,
            session_key: self.session_key.clone(),
            remote: self.remote_connection_id().map(str::to_owned),
            screen_off: self.screen_off_mode,
            ..dispatcher::GateContext::new(self.surface())
        }
    }

    /// The remote sandbox connection id, if this call targets one. `None`
    /// (incl. empty string) means the local host backend.
    pub fn remote_connection_id(&self) -> Option<&str> {
        self.sandbox_connection_id
            .as_deref()
            .filter(|s| !s.is_empty())
    }

    /// Project the renderer-supplied context into the borrow-tied
    /// [`ActionFacts`](super::policy::ActionFacts) the policy engine matches
    /// against. Mirrors `dispatcher::GateContext::facts`; production gating
    /// runs on the converted `GateContext`, so this helper is test-only.
    #[cfg(test)]
    fn facts(&self) -> super::policy::ActionFacts<'_> {
        super::policy::ActionFacts {
            process_name: self.process_name.as_deref(),
            window_title: self.window_title.as_deref(),
            target_url: self.target_url.as_deref(),
            click_x: self.click_x,
            click_y: self.click_y,
        }
    }
}

/// Refuse a repeated delivery before it can create another prompt or action.
#[cfg(feature = "tauri-host")]
pub(crate) fn reserve_local_invocation<'a>(
    state: &'a AutomationState,
    request: &tauri::ipc::Request<'_>,
) -> std::result::Result<Option<super::invocation::InvocationLease<'a>>, String> {
    let id = request
        .headers()
        .get(super::invocation::INVOCATION_HEADER)
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| {
            err_to_string(&AutomationError::PermissionDenied {
                reason: "invalid automation invocation identity".into(),
            })
        })?;
    state
        .invocations
        .reserve(id)
        .map_err(|error| err_to_string(&error))
}

/// Shared by the desktop command macro and typed action entry point, keeping
/// renderer identity scoped across the same asynchronous permission pipeline.
async fn run_context_gated<T, F, Fut>(
    app: Option<&AppHandle>,
    state: &AutomationState,
    ctx: &CallContext,
    gctx: dispatcher::GateContext,
    command: &str,
    do_call: F,
) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let admission = state.handle.execution_control().admit(
        ctx.session_key.as_deref(),
        ctx.turn_key.as_deref(),
        ctx.surface() == Surface::ComputerUse && ctx.remote_connection_id().is_none(),
    )?;
    let admission = match ctx.only_window {
        Some(window) => {
            if let Some(request) = &gctx.action {
                OnlyWindow::check_input(&request.action)?;
            }
            keep_in_window(&admission, window, app, state, ctx, command)?
        }
        None => admission,
    };
    let (admission, _operation) = match ctx.operation_id.as_deref() {
        Some(id) => {
            let (admission, operation) = admission.named(id)?;
            (admission, Some(operation))
        }
        None => (admission, None),
    };
    // Only now that everybody has agreed do the task's hands come in.
    let takes_over = ctx.only_window.is_some() && command == ACTING_COMMAND;
    run_with_admission(&admission, app, state, ctx, gctx, command, || {
        if takes_over {
            state.takeover.acting(&admission);
        }
        do_call()
    })
    .await
}

/// Tie a call to the window the person chose, and let them take over.
fn keep_in_window(
    admission: &super::execution::Admission,
    window: OnlyWindow,
    app: Option<&AppHandle>,
    state: &AutomationState,
    ctx: &CallContext,
    command: &str,
) -> Result<super::execution::Admission> {
    // A sandbox and the private display are not where the person chose it.
    let here = ctx.remote_connection_id().is_none() && !ctx.screen_off_mode;
    if !here || !WINDOW_COMMANDS.contains(&command) {
        return Err(OnlyWindow::elsewhere());
    }
    let sink = app.map(|app| std::sync::Arc::new(app.clone()) as _);
    state.takeover.watch(
        admission,
        command == ACTING_COMMAND,
        &state.input_monitor,
        &state.consent,
        sink,
    )?;
    Ok(admission.in_window(window))
}

// Strict window preflight resolves authoritative target facts under the
// same admission that will govern consent and the actual native operation.
async fn run_with_admission<T, F, Fut>(
    admission: &super::execution::Admission,
    app: Option<&AppHandle>,
    state: &AutomationState,
    ctx: &CallContext,
    gctx: dispatcher::GateContext,
    command: &str,
    do_call: F,
) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    admission
        .scope(dispatcher::run_gated(app, state, gctx, command, || {
            super::cua_route::with_agent_identity(
                ctx.session_key.clone(),
                ctx.character_id.clone(),
                async { do_call().await },
            )
        }))
        .await
}

/// Thin shim over the shared `dispatcher::run_gated` pipeline. Kept as a macro
/// so each `desktop_*` command can pass its `state.handle.METHOD(..).await`
/// expression inline (the args are `.clone()`d, so the wrapping closure borrows
/// rather than moves). The gate → consent → T5 policy → audit logic lives once
/// in `dispatcher::run_gated`; this just stringifies the typed error for the
/// Tauri boundary.
macro_rules! command_body {
    (
        $app:ident, $state:ident, $ctx:ident, $cmd_name:expr,
        $do_call:expr
    ) => {{
        $crate::automation::commands::run_context_gated(
            Some(&$app),
            $state.inner(),
            &$ctx,
            $ctx.gate_context(),
            $cmd_name,
            || async { $do_call },
        )
        .await
        .map_err(|e| err_to_string(&e))
    }};
}

/// ADR-0194 — capture the frontmost application window for the desktop chat
/// copilot. Runs on the dedicated `chatCopilot` surface: asks every time by
/// default, is not silenced by the automation engine switch, and accepts only
/// this command (`permission::evaluate_chat_copilot`). The frontmost app is
/// probed first so the whitelist tier and the consent prompt can name it.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_capture_frontmost_window(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
) -> std::result::Result<FrontmostWindowCapture, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    // Without the macOS Screen Recording grant a window capture comes back
    // blank; say so instead of OCR-ing an empty frame. Never request the
    // grant implicitly (ADR-0095): the renderer links to System Settings.
    if !super::platform::shared::screen_capture::screen_capture_permitted() {
        return Err(err_to_string(&AutomationError::PermissionDenied {
            reason: super::worker::CHAT_COPILOT_SCREEN_RECORDING_REQUIRED.into(),
        }));
    }
    // Pin the target (and its credential state) now: answering the consent
    // prompt can move focus to Cognia before the capture runs.
    let target = state
        .handle
        .pin_chat_copilot_window(state.gate.settings().redact_screenshots)
        .await
        .map_err(|e| err_to_string(&e))?;
    let gctx = super::dispatcher::GateContext {
        process_name: target.process_name.clone(),
        window_title: target.window_title.clone(),
        ..super::dispatcher::GateContext::new(Surface::ChatCopilot)
    };
    super::dispatcher::run_gated(
        Some(&app),
        state.inner(),
        gctx,
        super::permission::CHAT_COPILOT_CAPTURE_COMMAND,
        || async { state.handle.capture_chat_copilot_window(target).await },
    )
    .await
    .map_err(|e| err_to_string(&e))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_capabilities(
    state: State<'_, AutomationState>,
) -> std::result::Result<Capabilities, String> {
    // Capabilities is a probe — no permission gate needed. It just reports
    // what the back-end advertises, never touches the desktop.
    state
        .handle
        .capabilities()
        .await
        .map_err(|e| err_to_string(&e))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_get_focus(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    ctx: Option<CallContext>,
) -> std::result::Result<ElementInfo, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = ctx.unwrap_or_default();
    command_body!(
        app,
        state,
        ctx,
        "get_focus",
        super::cua_route::get_focus(&state.handle, &state.cua, ctx.remote_connection_id()).await
    )
}

/// Subscribe to live UI events (v1: focus-changed). Read-only per the
/// permission model (`subscribe_events` is an observing call); events reach
/// the renderer on `automation:uia-event` via the sink wired in `lib.rs`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_subscribe_events(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    filter: EventFilter,
    ctx: Option<CallContext>,
) -> std::result::Result<SubscriptionId, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = ctx.unwrap_or_default();
    command_body!(
        app,
        state,
        ctx,
        "subscribe_events",
        match ctx.remote_connection_id() {
            Some(_) => Err(AutomationError::UnsupportedPlatform),
            None => state.handle.subscribe_events(filter.clone()).await,
        }
    )
}

/// Stop a live UI-event subscription (the paired watcher thread exits).
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_unsubscribe(
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    sub: SubscriptionId,
    ctx: Option<CallContext>,
) -> std::result::Result<(), String> {
    let ctx = ctx.unwrap_or_default();
    command_body!(
        app,
        state,
        ctx,
        "unsubscribe",
        match ctx.remote_connection_id() {
            Some(_) => Err(AutomationError::UnsupportedPlatform),
            None => state.handle.unsubscribe(sub.clone()).await,
        }
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTreeArgs {
    #[serde(default)]
    pub root: Option<ElementRef>,
    #[serde(default)]
    pub opts: TreeOpts,
    #[serde(default)]
    pub ctx: CallContext,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_list_apps(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    ctx: Option<CallContext>,
) -> std::result::Result<Vec<super::session::RunningApplication>, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = ctx.unwrap_or_default();
    command_body!(
        app,
        state,
        ctx,
        "list_apps",
        match ctx.remote_connection_id() {
            // A sandbox is looked at as a whole, so it has no windows to choose.
            Some(id) => state
                .cua
                .remote_list_apps(id)
                .await
                .map(|apps| apps.into_iter().map(Into::into).collect()),
            None => state.handle.list_apps().await,
        }
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAppStateArgs {
    pub session_id: String,
    pub locator: AppLocator,
    #[serde(default)]
    pub options: GetAppStateOptions,
    #[serde(default)]
    pub ctx: CallContext,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_get_app_state(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: GetAppStateArgs,
) -> std::result::Result<UiStateRevision, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let session_id = args.session_id;
    let locator = args.locator;
    let options = args.options;
    let turn_binding = ctx
        .turn_key
        .clone()
        .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
    // ADR-0020 W1. Only the operator setting is read here. The credential
    // window probe and the redaction itself run inside the worker capture, so
    // the frame the session STORES is already redacted. Do not move the
    // redaction back to this boundary: `zoom` crops the stored frame, and a
    // revision-local redaction would be undone by the next `zoom` call.
    let redact_enabled = state.gate.settings().redact_screenshots;
    // Settings → Automation → Behavior → "Skip unchanged screenshots". Read
    // here (not inside the closure) for the same reason as redaction: the
    // macro body borrows `state` and the setting must be sampled once per call.
    let dedup_enabled = state.gate.settings().screenshot_dedup;
    let dedup_surface = ctx.surface();
    // Settings -> Automation -> Behavior. Bounds the frame handed to the
    // caller. `desktop_screenshot` reads the same setting, and the capture
    // keeps the full-resolution frame so `zoom` still reads native pixels.
    let scaling = state.gate.settings().screenshot_scaling;
    command_body!(
        app,
        state,
        ctx,
        "get_app_state",
        async {
            let mut revision = match ctx.remote_connection_id() {
                Some(id) => {
                    state
                        .cua
                        .remote_get_app_state(
                            id,
                            session_id.clone(),
                            turn_binding.clone(),
                            locator.clone(),
                            options.clone(),
                            scaling,
                        )
                        .await?
                }
                None => {
                    state
                        .handle
                        .get_app_state(
                            session_id.clone(),
                            turn_binding.clone(),
                            locator.clone(),
                            options.clone(),
                            redact_enabled,
                            scaling,
                        )
                        .await?
                }
            };
            // Runs after redaction, so a redacted frame is compared as the
            // model will actually see it: two consecutive redacted captures
            // are one black image and dedupe correctly.
            state
                .screenshot_dedup
                .apply(&mut revision, dedup_enabled, dedup_surface);
            Ok(revision)
        }
        .await
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryElementsArgs {
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    #[serde(default)]
    pub locator: Locator,
    #[serde(default = "default_query_limit")]
    pub limit: usize,
    #[serde(default)]
    pub ctx: CallContext,
}

fn default_query_limit() -> usize {
    100
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_query_elements(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: QueryElementsArgs,
) -> std::result::Result<Vec<UiTreeNode>, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let session_id = args.session_id;
    let lineage_id = args.lineage_id;
    let revision = args.revision;
    let locator = args.locator;
    let limit = args.limit;
    command_body!(
        app,
        state,
        ctx,
        "query_elements",
        match ctx.remote_connection_id() {
            Some(id) =>
                state
                    .cua
                    .remote_query_elements(id, &session_id, &lineage_id, revision, &locator, limit)
                    .await,
            None =>
                state
                    .handle
                    .query_elements(
                        session_id.clone(),
                        lineage_id.clone(),
                        revision,
                        locator.clone(),
                        limit
                    )
                    .await,
        }
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomArgs {
    pub session_id: String,
    pub lineage_id: String,
    pub revision: u64,
    pub region: Rect,
    #[serde(default)]
    pub ctx: CallContext,
}

/// Crop the current revision's frame to one region.
///
/// Read-only and gated exactly like the other capture-bearing reads: it
/// exposes pixels the caller has already been shown, but it still exposes
/// screen content, so it goes through the same permission / consent / audit
/// path rather than around it.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_zoom(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: ZoomArgs,
) -> std::result::Result<super::session::ZoomedRegion, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let session_id = args.session_id;
    let lineage_id = args.lineage_id;
    let revision = args.revision;
    let region = args.region;
    command_body!(
        app,
        state,
        ctx,
        "zoom",
        match ctx.remote_connection_id() {
            Some(id) =>
                state
                    .cua
                    .remote_zoom(id, &session_id, &lineage_id, revision, region)
                    .await,
            None =>
                state
                    .handle
                    .zoom_region(session_id.clone(), lineage_id.clone(), revision, region)
                    .await,
        }
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpandElementArgs {
    pub handle: ElementHandle,
    #[serde(default)]
    pub continuation_token: Option<String>,
    #[serde(default = "default_expand_limit")]
    pub limit: usize,
    #[serde(default)]
    pub ctx: CallContext,
}

fn default_expand_limit() -> usize {
    super::session::EXPANSION_PAGE_MAX_NODES
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_expand_element(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: ExpandElementArgs,
) -> std::result::Result<ExpandedElements, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let handle = args.handle;
    let continuation_token = args.continuation_token;
    let limit = args.limit;
    command_body!(
        app,
        state,
        ctx,
        "expand_element",
        match ctx.remote_connection_id() {
            Some(id) =>
                state
                    .cua
                    .remote_expand(id, &handle, continuation_token.as_deref(), limit)
                    .await,
            None =>
                state
                    .handle
                    .expand_element(handle.clone(), continuation_token.clone(), limit)
                    .await,
        }
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerformActionArgs {
    pub request: ActionRequest,
    #[serde(default)]
    pub ctx: CallContext,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_perform_action(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: PerformActionArgs,
) -> std::result::Result<ActionResult, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let request = args.request;
    let turn_binding = ctx.turn_key.clone().unwrap_or_default();
    let gctx = dispatcher::GateContext {
        action: Some(request.clone()),
        ..ctx.gate_context()
    };
    let delivery = gctx.delivery.clone();
    run_context_gated(
        Some(&app),
        state.inner(),
        &ctx,
        gctx,
        "perform_action",
        || async {
            let result = match ctx.remote_connection_id() {
                Some(id) => {
                    // The local worker checks again before it sends input. A
                    // sandbox does not know this call can be stopped.
                    super::execution::check_call()?;
                    state
                        .cua
                        .remote_perform_action(id, request, &turn_binding)
                        .await?
                }
                None => state.handle.perform_action(request, turn_binding).await?,
            };
            delivery.set(&result);
            Ok(result)
        },
    )
    .await
    .map_err(|e| err_to_string(&e))
}

#[cfg(any(test, all(feature = "tauri-host", debug_assertions)))]
fn consent_probe_allowed(flag: Option<&str>, label: &str, url: &url::Url) -> bool {
    flag == Some("1")
        && label == "main"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
        )
}

#[cfg(any(test, all(feature = "tauri-host", debug_assertions)))]
async fn run_consent_probe(
    app: Option<&AppHandle>,
    enf: &dispatcher::Enforcement,
    session_key: &str,
    operation_id: &str,
) -> Result<String> {
    if session_key.trim().is_empty() || session_key.len() > 256 || operation_id.trim().is_empty() {
        return Err(super::execution::refused());
    }
    let control = enf
        .execution
        .as_ref()
        .ok_or_else(super::execution::refused)?;
    let (admission, _operation) = control
        .admit(Some(session_key), None, false)?
        .named(operation_id)?;
    let ctx = dispatcher::GateContext {
        session_key: Some(session_key.to_owned()),
        force_tier: Some(Tier::PerCall),
        ..dispatcher::GateContext::new(Surface::Workflow)
    };
    let call = dispatcher::run_gated_enf(
        app,
        enf,
        ctx,
        super::permission::E2E_CONSENT_PROBE,
        || async { Ok(operation_id.to_owned()) },
    );
    admission.scope(call).await
}

#[cfg(all(feature = "tauri-host", debug_assertions))]
#[tauri::command]
pub async fn automation_e2e_consent_probe(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    request: tauri::ipc::Request<'_>,
    state: State<'_, AutomationState>,
    session_key: String,
    operation_id: String,
) -> std::result::Result<String, String> {
    let flag = std::env::var("COGNIA_E2E_CONSENT_PROBE").ok();
    let url = webview.url().map_err(|error| error.to_string())?;
    if !consent_probe_allowed(flag.as_deref(), webview.label(), &url) {
        return Err(err_to_string(&AutomationError::PermissionDenied {
            reason: "automation consent probe unavailable".into(),
        }));
    }
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let enf = dispatcher::Enforcement::from_state(state.inner());
    run_consent_probe(Some(&app), &enf, &session_key, &operation_id)
        .await
        .map_err(|error| err_to_string(&error))
}

/// Stop one named call: close its prompt, keep it from starting, or end it
/// between two inputs. Nothing else is touched, so it needs no permission. A
/// call that already sent part of its input still answers with its own result.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_cancel_operation(
    state: State<'_, AutomationState>,
    operation_id: String,
) -> std::result::Result<(), String> {
    state
        .handle
        .execution_control()
        .cancel_operation(&operation_id);
    Ok(())
}

/// The renderer asks the person something for the work of this conversation, or
/// has the answer. Until then a hand on the mouse is on its way to the answer.
/// It says so again while it waits, because a page that is gone never says that
/// it has the answer.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_ask_person(
    state: State<'_, AutomationState>,
    session_key: String,
    question_id: String,
    waiting: bool,
) -> std::result::Result<(), String> {
    state
        .takeover
        .ask_person(&session_key, &question_id, waiting);
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_read_tree(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: ReadTreeArgs,
) -> std::result::Result<Vec<ElementInfo>, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let root = args.root;
    let opts = args.opts;
    command_body!(
        app,
        state,
        ctx,
        "read_tree",
        super::cua_route::read_tree(
            &state.handle,
            &state.cua,
            ctx.remote_connection_id(),
            root.clone(),
            opts.clone()
        )
        .await
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotArgs {
    #[serde(default)]
    pub opts: ScreenshotOpts,
    #[serde(default)]
    pub ctx: CallContext,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_screenshot(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: ScreenshotArgs,
) -> std::result::Result<Screenshot, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let opts = args.opts;
    // ADR-0020 W1 — redact when the operator opted in AND a credential
    // window is on screen. We post-process inside the same command body
    // so the audit row still records a successful screenshot (with a
    // separate `error: None`, `decision: "allow"`), but the bytes the
    // model sees are a black image of identical dimensions.
    let redact_enabled = state.gate.settings().redact_screenshots;
    // Screenshot down-scaling (Settings → Automation → Behavior). Applied
    // after capture + redaction so local AND cua-remote frames scale through
    // one code path; `downscale_encoded` is a no-op when already within
    // bounds and stamps `source_width/height` for the renderer-side
    // coordinate scaler when it shrinks.
    let scaling = state.gate.settings().screenshot_scaling;
    command_body!(
        app,
        state,
        ctx,
        "screenshot",
        async {
            let shot = super::cua_route::screenshot(
                &state.handle,
                &state.cua,
                ctx.remote_connection_id(),
                opts.clone(),
            )
            .await?;
            let shot = if redact_enabled
                && super::platform::shared::credential_window::is_credential_window_focused()
            {
                super::platform::shared::screenshot::redact_screenshot(shot)?
            } else {
                shot
            };
            if scaling.enabled {
                super::platform::shared::screenshot::downscale_encoded(
                    shot,
                    scaling.max_width,
                    scaling.max_height,
                )
            } else {
                Ok(shot)
            }
        }
        .await
    )
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_audit_snapshot(
    state: State<'_, AutomationState>,
    limit: Option<usize>,
) -> std::result::Result<Vec<AuditEntry>, String> {
    Ok(state.audit.recent(limit.unwrap_or(super::audit::AUDIT_CAP)))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_settings_get(
    state: State<'_, AutomationState>,
) -> std::result::Result<super::permission::AutomationSettings, String> {
    Ok(state.gate.settings())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_session_engine_get(
    state: State<'_, AutomationState>,
) -> std::result::Result<super::engine_config::EngineStatus, String> {
    let host = state.handle.session_engine();
    tokio::task::spawn_blocking(move || host.status())
        .await
        .map_err(|_| "configError".to_string())?
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_session_engine_set(
    state: State<'_, AutomationState>,
    expected_revision: u64,
    expected_generation: String,
    desired_engine: super::engine_config::SessionEngineId,
    recovery_token: Option<String>,
) -> std::result::Result<super::engine_config::EngineStatus, String> {
    let host = state.handle.session_engine();
    tokio::task::spawn_blocking(move || {
        super::engine_config::save(
            expected_revision,
            &expected_generation,
            desired_engine,
            recovery_token.as_deref(),
        )?;
        host.status()
    })
    .await
    .map_err(|_| "configError".to_string())?
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_session_engine_probe(
    state: State<'_, AutomationState>,
) -> std::result::Result<super::engine_config::EngineStatus, String> {
    let host = state.handle.session_engine();
    let control = state.handle.execution_control();
    tokio::task::spawn_blocking(move || {
        let admission = control
            .admit_probe()
            .map_err(|_| "probeUnavailable".to_string())?;
        let _delivery = admission
            .enter_delivery()
            .map_err(|_| "probeUnavailable".to_string())?;
        host.probe(&admission)
    })
    .await
    .map_err(|_| "probeUnavailable".to_string())?
}

/// What a settings change left in force. `save_error` means it is in force now
/// but will be gone after a restart.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsChange {
    pub settings: super::permission::AutomationSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_error: Option<String>,
}

/// Save what the gate holds, off the async runtime.
async fn save_settings(state: &AutomationState) -> SettingsChange {
    let gate = state.gate.clone();
    let file = state.settings_file.clone();
    let saved = tokio::task::spawn_blocking(move || file.save(|| gate.settings()))
        .await
        .unwrap_or_else(|error| Err(error.to_string()));
    SettingsChange {
        settings: state.gate.settings(),
        save_error: saved.err(),
    }
}

/// Change the fields in `patch` and leave the rest alone (RFC 7396). The
/// on/off switch is not one of them: see `automation_set_enabled`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_settings_set(
    state: State<'_, AutomationState>,
    patch: serde_json::Value,
) -> std::result::Result<SettingsChange, String> {
    state.gate.patch(&patch)?;
    Ok(save_settings(&state).await)
}

/// The operator's on/off switch. On is the deliberate "resume" that ends an
/// emergency stop. Off releases everything the emergency stop releases.
///
/// `halts_seen` is `HaltStatus::halts` as the operator's screen last had it. If
/// automation was stopped since, by the shortcut or another device, the stop is
/// the newer decision: it stays, and the answer says `enabled: false`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_set_enabled(
    state: State<'_, AutomationState>,
    enabled: bool,
    halts_seen: Option<u64>,
) -> std::result::Result<SettingsChange, String> {
    if enabled {
        super::kill_switch::turn_on(&state, halts_seen);
    } else {
        super::kill_switch::turn_off(&state);
    }
    Ok(save_settings(&state).await)
}

/// What has been let go of since automation was stopped or turned off. The
/// parts end separately: input first, then the display and the recorder.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_halt_status(
    state: State<'_, AutomationState>,
) -> std::result::Result<super::kill_switch::HaltStatus, String> {
    Ok(super::kill_switch::halt_status(&state))
}

/// Whether the runtime emergency kill switch is currently engaged. Lets the
/// Settings UI show the engaged state and route "enable" through the explicit
/// resume path.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_kill_switch_engaged(
    state: State<'_, AutomationState>,
) -> std::result::Result<bool, String> {
    Ok(state.gate.kill_switch_engaged())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_kill_switch(
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
) -> std::result::Result<super::kill_switch::KillSwitchEvent, String> {
    // Every trigger — this command, the tray item, the global hotkey — goes
    // through one helper, so "what does the kill switch do?" has a single
    // answer. See `kill_switch::engage` for the table of what each path used to
    // do instead.
    Ok(super::kill_switch::engage(
        &app,
        &state,
        super::kill_switch::KillSwitchCause::Renderer,
    ))
}

// ─────────────────────────────────────────────────────────────────────────────
// Screen-off Computer Use — virtual display commands (ADR-0020 follow-up).
// ─────────────────────────────────────────────────────────────────────────────

/// `probe_health` is not cheap everywhere: on macOS it runs TCC preflights, an
/// IOKit read and takes the native lock, which an arm or release holds for up
/// to ~3 s. Keep it off the async runtime.
#[cfg(any(feature = "tauri-host", target_os = "macos", test))]
async fn probe_health_blocking() -> std::result::Result<VirtualDisplayHealth, String> {
    tokio::task::spawn_blocking(virtual_display::probe_health)
        .await
        .map_err(|e| format!("health probe task join failed: {e}"))
}

/// Read-only health snapshot for the Settings → Automation → Screen-off card.
/// Overlays the live controller status (active monitor / last error) onto the
/// platform + driver-install probe. Safe to poll.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn virtual_display_health_probe(
    state: State<'_, AutomationState>,
) -> std::result::Result<VirtualDisplayHealth, String> {
    let mut health = probe_health_blocking().await?;
    let status = state.virtual_display.status();
    if let Some(monitor) = status.active_monitor {
        health.active_monitor = monitor;
    }
    if let Some(err) = status.last_error {
        if !err.is_empty() {
            health.last_error = err;
        }
    }
    Ok(health)
}

/// Trigger the UAC-elevated bundled virtual-display driver install. The setup
/// binary's manifest requests administrator, so launching it surfaces the UAC
/// prompt. Mirrors the sandbox `first_time_setup` shape.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn virtual_display_setup() -> std::result::Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use tokio::process::Command;
        let exe = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("cognia-vdd-setup.exe")))
            .unwrap_or_else(|| std::path::PathBuf::from("cognia-vdd-setup.exe"));
        // Elevate via `Start-Process -Verb RunAs` — surfaces the UAC prompt
        // (mirrors how the sandbox setup binary is elevated). We treat marker
        // presence as the source of truth for success rather than trusting the
        // PowerShell wrapper's exit code.
        let ps = format!(
            "Start-Process -FilePath '{}' -ArgumentList '--install' -Verb RunAs -Wait",
            exe.to_string_lossy().replace('\'', "''")
        );
        Command::from(background_command("powershell"))
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .status()
            .await
            .map_err(|e| format!("elevation launch failed: {e}"))?;
        let installed = virtual_display::marker_path()
            .map(|p| p.exists())
            .unwrap_or(false);
        if !installed {
            return Err(
                "virtual display setup did not complete — the UAC prompt may have been denied"
                    .into(),
            );
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        // Built in: never launch the Windows elevated installer on macOS.
        let health = probe_health_blocking().await?;
        if health.available {
            Ok(())
        } else {
            Err(health.last_error)
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Err("unsupported: no screen-off backend for this platform".into())
    }
}

/// Probe summary for the "Test screen-off capture" button.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDisplayProbeResult {
    pub width: u32,
    pub height: u32,
    pub non_black: bool,
    pub monitor: String,
}

/// One-shot capture probe: ensure a virtual display, screenshot it,
/// heuristically check the frame isn't uniformly black, then release. Returns
/// a summary — NOT the image bytes (no 4K PNG over IPC for a health check).
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn virtual_display_probe(
    state: State<'_, AutomationState>,
) -> std::result::Result<VirtualDisplayProbeResult, String> {
    // `arm()` blocks on the controller thread (it acquires + sets primary);
    // keep it off the async runtime.
    let controller = state.virtual_display.clone();
    let lease = tokio::task::spawn_blocking(move || controller.acquire_probe())
        .await
        .map_err(|e| format!("probe lease task join failed: {e}"))??;
    let monitor = lease.monitor.clone();
    // The lease drops on success, error or cancellation, and cannot release
    // an action-owned display or a later controller generation.
    let opts = super::types::ScreenshotOpts {
        monitor_id: Some(monitor.clone()),
        ..Default::default()
    };
    let shot = state
        .handle
        .screenshot(opts)
        .await
        .map_err(|e| format!("capture_failure: {e}"))?;
    if !lease.is_current() {
        return Err("capture_failure: virtual-display lease was invalidated during capture".into());
    }
    // Lightweight non-black heuristic: a uniformly black PNG compresses to a
    // few hundred bytes; a real desktop frame is far larger. We avoid decoding
    // (the `image` crate is feature-gated off by default) — the rigorous black
    // check is the on-hardware acceptance step in the plan.
    let approx_bytes = shot.bytes.len() * 3 / 4;
    Ok(VirtualDisplayProbeResult {
        width: shot.width,
        height: shot.height,
        non_black: approx_bytes > 8_192,
        monitor,
    })
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDisplayReleaseArgs {
    pub session_id: String,
}

/// A chat session was deleted: take down the virtual display if that session
/// was the one using it.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn virtual_display_release(
    state: State<'_, AutomationState>,
    args: VirtualDisplayReleaseArgs,
) -> std::result::Result<(), String> {
    state.virtual_display.release_for_session(&args.session_id);
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_cursor_position(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    ctx: Option<CallContext>,
) -> std::result::Result<Point, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = ctx.unwrap_or_default();
    command_body!(
        app,
        state,
        ctx,
        "cursor_position",
        super::cua_route::cursor_position(&state.handle, &state.cua, ctx.remote_connection_id())
            .await
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickAtPointArgs {
    pub point: Point,
    #[serde(default)]
    pub ctx: CallContext,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_pick_at_point(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    state: State<'_, AutomationState>,
    args: PickAtPointArgs,
) -> std::result::Result<ElementInfo, String> {
    let _invocation = reserve_local_invocation(state.inner(), &request)?;
    let ctx = args.ctx;
    let point = args.point;
    command_body!(
        app,
        state,
        ctx,
        "pick_at_point",
        super::cua_route::pick_at_point(
            &state.handle,
            &state.cua,
            ctx.remote_connection_id(),
            point
        )
        .await
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Consent response. The renderer-side overlay invokes this when the user
// clicks Allow once / Always allow this session / Reject. `prompt` is
// optional for wire compatibility with older clients. The broker deliberately
// ignores this untrusted copy and derives grants from the registered request.
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentRespondArgs {
    pub id: String,
    pub allow: bool,
    #[serde(default)]
    pub persist: bool,
    #[serde(default)]
    pub prompt: Option<super::permission::ConsentPrompt>,
    /// How long the "don't ask again" grant should live, in ms. Ignored
    /// unless `allow && persist`. Absent = the broker's default window; the
    /// broker also clamps the ceiling, so this is a request, not a mandate.
    #[serde(default)]
    pub grant_duration_ms: Option<u64>,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_consent_pending(
    state: State<'_, AutomationState>,
) -> std::result::Result<Vec<super::consent::ConsentRequestEvent>, String> {
    Ok(automation_consent_pending_for_broker(&state.consent))
}

/// Read-only recovery for a renderer whose listener missed the initial emit.
pub fn automation_consent_pending_for_broker(
    broker: &ConsentBroker,
) -> Vec<super::consent::ConsentRequestEvent> {
    broker.pending_requests()
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_consent_respond(
    state: State<'_, AutomationState>,
    args: ConsentRespondArgs,
) -> std::result::Result<(), String> {
    state
        .consent
        .resolve_registered(&args.id, args.allow, args.persist, args.grant_duration_ms);
    Ok(())
}

/// Host-neutral response path used by cognia-server.
pub fn automation_consent_respond_for_broker(
    broker: &super::consent::ConsentBroker,
    args: ConsentRespondArgs,
) {
    broker.resolve_registered(&args.id, args.allow, args.persist, args.grant_duration_ms);
}

// ─────────────────────────────────────────────────────────────────────────────
// ADR-0028 / T5 — per-action policy persistence. The renderer writes the
// policy via `automation_policy_set` whenever the user edits the editor
// card; reads via `automation_policy_get` on mount + after writes for
// round-trip confidence. The dispatcher consults `PolicyState` directly,
// so writes take effect on the very next call without a restart.
// ─────────────────────────────────────────────────────────────────────────────

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_policy_get(
    state: State<'_, AutomationState>,
) -> std::result::Result<Policy, String> {
    Ok(state.policy.get())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn automation_policy_set(
    state: State<'_, AutomationState>,
    policy: Policy,
) -> std::result::Result<PolicyChange, String> {
    // ADR-0020 W1 — `PolicyState::set` now compiles regex up-front; map
    // a compile failure to the same JSON-error shape used elsewhere
    // (the renderer's policy editor displays it inline so the operator
    // can correct the offending row instead of every action silently
    // failing later). Only persist once the in-memory set succeeds, so a
    // bad regex never lands on disk to brick the next boot.
    state.policy.set(policy).map_err(|e| e.to_string())?;
    let current = state.policy.clone();
    let file = state.policy_file.clone();
    let saved = tokio::task::spawn_blocking(move || file.save(|| current.get()))
        .await
        .unwrap_or_else(|error| Err(error.to_string()));
    Ok(PolicyChange {
        save_error: saved.err(),
    })
}

/// A policy that was accepted is in force. `save_error` means it will be gone
/// after a restart.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyChange {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_error: Option<String>,
}

/// ADR-0020 W1 — pull (and clear) the most recent backend init failure.
/// The Overview tab calls this once on mount so a failure that happened
/// before any renderer attached an event listener for
/// `automation:backend-init-failed` is still rendered as a destructive
/// `<Alert>`. Returns `None` when no failure is pending — the common
/// case on healthy installs.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn automation_drain_init_failure(
) -> std::result::Result<Option<super::InitFailure>, String> {
    Ok(super::drain_init_failure())
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn virtual_display_health_probe_runs_off_the_async_runtime() {
        // Read-only on every platform: no display is created.
        let health = super::probe_health_blocking().await.unwrap();
        assert_eq!(health.backend, super::virtual_display::BACKEND_ID);
    }
    #[test]
    fn managed_context_preserves_renderer_identity_and_never_launches_on_local_host() {
        let ctx: CallContext = serde_json::from_value(serde_json::json!({
            "sessionKey":"session", "characterId":"character", "sandboxConnectionId":"managed:unknown:1",
        }))
        .unwrap();
        assert_eq!(ctx.session_key.as_deref(), Some("session"));
        assert_eq!(ctx.character_id.as_deref(), Some("character"));
        assert_eq!(ctx.remote_connection_id(), Some("managed:unknown:1"));
        assert!(ctx.require_local_target().is_err());
        assert!(CallContext::default().require_local_target().is_ok());
    }

    #[tokio::test]
    async fn managed_identity_survives_the_command_permission_pipeline_and_typed_dispatch() {
        use crate::cua_sandbox::managed::service::delegation::tests::identity_fixture;
        let (_directory, service, row, calls) = identity_fixture().await;
        let installed = crate::cua_sandbox::registry::install_for_test(&service).await;
        let handle = super::super::worker::Worker::spawn(|| {
            Box::new(super::super::backend::StubBackend {
                platform: Platform::Unsupported,
            })
        });
        let gate = PermissionGate::new(super::super::permission::AutomationSettings::default());
        gate.set_enabled(true);
        gate.update(|settings| settings.per_surface.computer_use.tier = Tier::Whitelist);
        let state = AutomationState::new(
            handle.clone(),
            gate,
            AuditRing::new(),
            ConsentBroker::new(),
            PolicyState::default(),
            VirtualDisplayController::spawn(
                || Box::new(virtual_display::NoopDriver::new("test")),
                None,
                None,
            ),
            Default::default(),
        );
        for (session, character, allowed) in [
            (None, None, false),
            (Some("other"), None, false),
            (Some("chat"), None, true),
            (None, Some("character"), true),
        ] {
            let ctx = CallContext {
                session_key: session.map(str::to_owned),
                character_id: character.map(str::to_owned),
                sandbox_connection_id: Some(format!("managed:{}:{}", row.id, row.generation)),
                ..Default::default()
            };
            let gctx = dispatcher::GateContext {
                session_key: ctx.session_key.clone(),
                ..dispatcher::GateContext::new(Surface::ComputerUse)
            };
            let result = run_context_gated(None, &state, &ctx, gctx, "cursor_position", || {
                super::super::cua_route::cursor_position(
                    &state.handle,
                    &state.cua,
                    ctx.remote_connection_id(),
                )
            })
            .await;
            assert_eq!(result.is_ok(), allowed, "{session:?}/{character:?}: {result:?}");
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        let ctx = CallContext {
            sandbox_connection_id: Some("managed:unknown:1".into()),
            ..Default::default()
        };
        assert!(super::super::cua_route::cursor_position(
            &state.handle,
            &state.cua,
            ctx.remote_connection_id(),
        )
        .await
        .is_err());
        handle.shutdown().await;
        drop(installed);
    }

    #[test]
    fn virtual_display_probe_preserves_verified_monitor_and_legacy_non_black_field() {
        let probe = super::VirtualDisplayProbeResult {
            width: 1920,
            height: 1080,
            non_black: false,
            monitor: "42".into(),
        };
        let json = serde_json::to_value(probe).unwrap();
        assert_eq!(json["monitor"], "42");
        assert_eq!(json["nonBlack"], false);
        assert!(json.get("non_black").is_none());
    }
    use super::*;

    #[test]
    fn e2e_consent_probe_needs_opt_in_and_the_packaged_main_view() {
        let allowed = |flag, label: &str, location: &str| {
            consent_probe_allowed(flag, label, &location.parse().unwrap())
        };
        for location in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            assert!(allowed(Some("1"), "main", location));
            assert!(!allowed(Some("1"), "browser-tab", location));
            assert!(!allowed(None, "main", location));
            assert!(!allowed(Some("0"), "main", location));
        }
        for location in [
            "http://localhost:3000/",
            "https://tauri.localhost.example.org/",
            "http://tauri.localhost:4000/",
            "https://user@tauri.localhost/",
        ] {
            assert!(!allowed(Some("1"), "main", location));
        }
    }

    #[tokio::test]
    async fn e2e_consent_probe_withdraws_only_the_cancelled_call_and_isolates_grants() {
        use crate::automation::execution::ExecutionControl;
        use crate::automation::permission::AutomationSettings;
        use futures_util::FutureExt;

        let control = ExecutionControl::default();
        let enf = dispatcher::Enforcement {
            execution: Some(control.clone()),
            gate: PermissionGate::new(AutomationSettings {
                enabled: true,
                default_tier: Tier::Whitelist,
                ..Default::default()
            }),
            audit: AuditRing::new(),
            consent: ConsentBroker::new(),
            policy: PolicyState::default(),
            consent_event_sink: Some(std::sync::Arc::new(|_| Ok(()))),
        };
        let first = run_consent_probe(None, &enf, "session", "first");
        let second = run_consent_probe(None, &enf, "session", "second");
        tokio::pin!(first, second);
        assert!(first.as_mut().now_or_never().is_none());
        let first_id = enf.consent.pending_requests()[0].id.clone();
        assert!(second.as_mut().now_or_never().is_none());
        assert_eq!(enf.consent.pending_requests().len(), 2);
        assert!(enf.audit.is_empty());

        control.cancel_operation("first");
        assert!(matches!(
            first.now_or_never(),
            Some(Err(AutomationError::PermissionDenied { .. }))
        ));
        assert!(second.as_mut().now_or_never().is_none());
        let mut pending = enf.consent.pending_requests();
        assert_eq!(pending.len(), 1);
        let event = pending.pop().unwrap();
        assert_ne!(event.id, first_id);
        assert_eq!(event.prompt.command, "automation_e2e_consent_probe");
        assert_eq!(event.prompt.session_key.as_deref(), Some("session"));
        assert_eq!(event.prompt.surface, Surface::Workflow);
        assert!(event.prompt.process_name.is_none() && event.prompt.window_title.is_none());
        assert!(event.thumbnail.is_none() && event.action.is_none() && !event.remote);
        enf.consent.resolve_registered(&event.id, true, true, None);
        assert_eq!(second.now_or_never().unwrap().unwrap(), "second");
        assert!(enf.consent.pending_requests().is_empty());
        assert!(enf.consent.has_session_grant(&event.prompt));
        let mut real_action = event.prompt;
        real_action.command = "perform_action".into();
        assert!(!enf.consent.has_session_grant(&real_action));

        let rows = enf.audit.snapshot();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].decision, AuditDecision::Deny);
        assert_eq!(rows[1].decision, AuditDecision::Consent);
        for row in rows {
            assert_eq!(row.command, "automation_e2e_consent_probe");
            assert!(row.action.is_none());
        }
    }

    #[tokio::test]
    async fn pending_snapshot_does_not_answer_or_grant_a_request() {
        let broker = ConsentBroker::new();
        let prompt = super::super::permission::ConsentPrompt {
            command: "click".into(),
            surface: Surface::ComputerUse,
            plugin_id: None,
            process_name: None,
            window_title: None,
            command_detail: None,
            session_key: None,
            desktop: None,
        };
        let expected = prompt.clone();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let request_broker = broker.clone();
        let task = tokio::spawn(async move {
            request_broker
                .request_with_emitter(prompt, 30_000, None, move |event| {
                    tx.send(event.clone()).map_err(|error| error.to_string())
                })
                .await
        });
        let event = rx.recv().await.unwrap();
        for _ in 0..2 {
            let pending = automation_consent_pending_for_broker(&broker);
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].id, event.id);
            assert!(pending[0].timeout_ms <= event.timeout_ms);
            assert!(!task.is_finished());
            assert!(!broker.has_session_grant(&expected));
        }
        broker.resolve_registered(&event.id, false, false, None);
        assert!(!task.await.unwrap());
        assert!(automation_consent_pending_for_broker(&broker).is_empty());
    }

    #[test]
    fn call_context_builds_facts_from_optional_fields() {
        let ctx = CallContext {
            surface: Some(Surface::ComputerUse),
            plugin_id: None,
            process_name: Some("Chrome".into()),
            window_title: Some("Inbox".into()),
            target_url: Some("https://mail.example/".into()),
            click_x: Some(123),
            click_y: Some(456),
            force_tier: None,
            sandbox_connection_id: None,
            session_key: None,
            character_id: None,
            turn_key: None,
            screen_off_mode: false,
            operation_id: None,
            only_window: None,
        };
        let facts = ctx.facts();
        assert_eq!(facts.process_name, Some("Chrome"));
        assert_eq!(facts.window_title, Some("Inbox"));
        assert_eq!(facts.target_url, Some("https://mail.example/"));
        assert_eq!(facts.click_x, Some(123));
        assert_eq!(facts.click_y, Some(456));
    }

    #[test]
    fn call_context_force_tier_round_trips_through_deserialization() {
        // Wire-shape sanity: the sidecar forwards `forceTier` as a
        // camelCase string ("perCall"); our serde rename must accept it
        // and the typed value must thread through `maybe_upgrade_to_consent`.
        let raw = serde_json::json!({
            "surface": "computerUse",
            "forceTier": "perCall",
        });
        let ctx: CallContext = serde_json::from_value(raw).unwrap();
        assert_eq!(ctx.force_tier, Some(Tier::PerCall));
        assert_eq!(ctx.surface(), Surface::ComputerUse);
    }

    #[test]
    fn call_context_force_tier_absent_deserializes_as_none() {
        let raw = serde_json::json!({ "surface": "computerUse" });
        let ctx: CallContext = serde_json::from_value(raw).unwrap();
        assert!(ctx.force_tier.is_none());
    }

    #[test]
    fn a_context_field_of_another_version_is_ignored() {
        let ctx: CallContext = serde_json::from_value(serde_json::json!({
            "surface": "computerUse",
            "sandboxConfine": { "writable": ["/tmp"], "network": "off" },
        }))
        .unwrap();
        assert_eq!(ctx.surface(), Surface::ComputerUse);
    }

    #[test]
    fn call_context_defaults_surface_to_workflow() {
        let ctx = CallContext::default();
        assert_eq!(ctx.surface(), Surface::Workflow);
        let facts = ctx.facts();
        assert!(facts.process_name.is_none());
        assert!(facts.window_title.is_none());
        assert!(facts.target_url.is_none());
        assert!(facts.click_x.is_none());
        assert!(facts.click_y.is_none());
    }
}
