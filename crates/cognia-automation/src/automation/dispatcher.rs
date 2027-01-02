//! Unified automation dispatcher.
//!
//! Every entry point into the automation backend — the renderer `desktop_*`
//! commands, the computer-use plugin's native tools, and the External Bridge
//! MCP proxy — funnels through here so the permission gate, HITL consent, T5
//! per-action policy, and audit trail are applied in exactly one place.
//!
//! [`run_gated`] is the gate → consent → policy → run → audit skeleton. It takes
//! an `Option<&AppHandle>`: `Some` for renderer/plugin calls that can show the
//! consent overlay, `None` for the headless MCP proxy where a `RequireConsent`
//! decision can only resolve to *deny* (no overlay exists). Audit rows are
//! always recorded in the ring; they are only *emitted* to the renderer when an
//! `AppHandle` is present.

use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use super::host::AppHandle;

use super::audit::{ActionOutcome, AuditAction, AuditEntry, AuditRing, Decision as AuditDecision};
use super::commands::{emit_audit, err_to_string, now_ms, AutomationState};
use super::consent::action::ActionVerb;
use super::consent::{
    ConsentAction, ConsentBroker, ConsentDetails, ConsentRequestEvent, ConsentThumbnail,
};
use super::cua_route;
use super::execution::{self, Admission, TargetRule};
use super::permission::{
    maybe_upgrade_to_consent, strict_window_command, Call, ConsentPrompt, Decision, PermissionGate,
    RateKey, Surface, TargetMeta, Tier, MIN_CONSENT_TIMEOUT_MS,
};
use super::platform::shared::{credential_window, screenshot};
use super::policy::{ActionFacts, Decision as PolicyDecision, PolicyState};
use super::session::{ActionPreview, ActionRequest, ActionResult, ActionTarget};
use super::types::*;
use super::virtual_display::VirtualDisplayController;
use super::worker::{map_session_error, AutomationHandle};
use crate::cua_sandbox::CuaSandboxRegistry;

pub type ConsentEventSink =
    Arc<dyn Fn(&ConsentRequestEvent) -> std::result::Result<(), String> + Send + Sync>;

/// Everything the gate / policy / audit pipeline needs about a call, owned so
/// the future has no borrow ties to the caller's `CallContext`. Built from the
/// renderer `CallContext` (via the `command_body!` macro) or assembled by the
/// plugin / proxy entry points.
pub struct GateContext {
    pub surface: Surface,
    pub plugin_id: Option<String>,
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    pub target_url: Option<String>,
    pub click_x: Option<i32>,
    pub click_y: Option<i32>,
    pub force_tier: Option<Tier>,
    /// Human-readable detail of the call, shown in the consent overlay so the
    /// operator sees what they're approving. `None` for calls whose verb already
    /// says everything.
    pub command_detail: Option<String>,
    /// Chat session tag, forwarded into the consent prompt so a session
    /// grant can't cross conversations. `None` for calls with no chat
    /// context (workflow steps, the headless MCP proxy).
    pub session_key: Option<String>,
    /// The request behind a `perform_action` call. The gate decides on the
    /// command alone; the prompt, the loop check and the audit row need to know
    /// what it does and to which control.
    pub action: Option<ActionRequest>,
    /// Sandbox desktop the call runs in. `None` is this computer.
    pub remote: Option<String>,
    /// The character works in screen-off mode: the call must use the virtual
    /// display and never the physical screen. Means nothing for a sandbox.
    pub screen_off: bool,
    /// Filled by the call with what became of `action`.
    pub delivery: DeliveryReport,
}

/// How a `perform_action` closure hands its result to the pipeline around it.
#[derive(Clone, Default)]
pub struct DeliveryReport(Arc<Mutex<Option<ActionResult>>>);

impl DeliveryReport {
    pub fn set(&self, result: &ActionResult) {
        *self.0.lock() = Some(result.clone());
    }
}

impl GateContext {
    /// An untargeted call. Use it as the base of a struct update.
    pub fn new(surface: Surface) -> Self {
        Self {
            surface,
            plugin_id: None,
            process_name: None,
            window_title: None,
            target_url: None,
            click_x: None,
            click_y: None,
            force_tier: None,
            command_detail: None,
            session_key: None,
            action: None,
            remote: None,
            screen_off: false,
            delivery: DeliveryReport::default(),
        }
    }

    fn target(&self) -> TargetMeta {
        TargetMeta {
            process_name: self.process_name.clone(),
            window_title: self.window_title.clone(),
        }
    }

    fn facts(&self) -> ActionFacts<'_> {
        ActionFacts {
            process_name: self.process_name.as_deref(),
            window_title: self.window_title.as_deref(),
            target_url: self.target_url.as_deref(),
            click_x: self.click_x,
            click_y: self.click_y,
        }
    }
}

/// Owned bundle of the four enforcement components. Each is Arc-backed so a
/// clone is cheap. Lets a headless caller that can't hold the managed
/// `AutomationState` — the External Bridge MCP proxy — still run through the
/// one pipeline instead of bypassing the gate.
#[derive(Clone)]
pub struct Enforcement {
    pub execution: Option<super::execution::ExecutionControl>,
    pub gate: PermissionGate,
    pub audit: AuditRing,
    pub consent: ConsentBroker,
    pub policy: PolicyState,
    /// Headless consent event sink. Desktop calls use `AppHandle::emit` and
    /// leave this unset; cognia-server publishes onto its authenticated bus.
    pub consent_event_sink: Option<ConsentEventSink>,
}

/// Largest base64 thumbnail payload we will attach to a consent request.
///
/// `/ws/v1/events` refuses a frame over 64 KiB
/// (`companion_api::ws::MAX_WS_FRAME_BYTES`), and a refused frame means the
/// remote approver silently never sees the prompt — the exact failure this
/// whole path exists to remove. This budget leaves room for the prompt fields
/// and the JSON framing wrapped around the image.
const MAX_THUMBNAIL_B64_BYTES: usize = 44 * 1024;

/// Boxes tried in order until the encoded thumbnail fits the budget. Detailed
/// screens (dense text, many windows) do not compress predictably, so a single
/// fixed size is not a guarantee — stepping down is.
const THUMBNAIL_BOXES: [(u32, u32); 3] = [(640, 400), (400, 250), (256, 160)];

/// Whether a consent prompt on `surface` carries a screen thumbnail.
///
/// Not for the chat copilot (ADR-0194): the operator is at the desk pressing
/// the shortcut, and the thumbnail would put a picture of their private chat
/// on the companion bus, which the capture's own consent exists to prevent.
fn wants_consent_thumbnail(surface: Surface) -> bool {
    surface != Surface::ChatCopilot
}

async fn request_window_consent(
    _prompt: &super::permission::ConsentPrompt,
    _handle: Option<&AutomationHandle>,
    _timeout_ms: u64,
) -> bool {
    #[cfg(all(target_os = "macos", feature = "tauri-host"))]
    if let Some(handle) = _handle {
        if let Ok(admission) = handle.execution_control().capture() {
            return super::consent::window::approve(_prompt, _timeout_ms, admission).await;
        }
    }
    false
}

/// Grab a downscaled screen thumbnail for a consent prompt, or `None` if
/// capture fails or nothing fits the frame budget. Dropping the image degrades
/// the consent surfaces to the text-only rendering they had before; emitting an
/// oversized frame would drop the whole prompt.
///
/// Redaction here is **forced**, not settings-driven: unlike a tool_result that
/// stays on the host, this frame leaves the desktop for a phone, so a focused
/// credential prompt is blanked even when the operator left global screenshot
/// redaction off.
///
/// This calls the backend directly rather than recursing through `run_gated`,
/// and that is deliberate — gating it would deadlock (a consent prompt whose
/// own capture needs a consent prompt) and there is nothing to gate: the image
/// is shown only to the operator being asked to authorize, never returned to
/// the model, never written to the audit ring, and never persisted.
///
/// The picture is of the desktop the action runs on. A sandbox action must not
/// be judged by a picture of this computer.
async fn capture_consent_thumbnail(
    desktops: Desktops<'_>,
    remote: Option<&str>,
) -> Option<ConsentThumbnail> {
    let shot = cua_route::screenshot(
        desktops.local,
        desktops.sandboxes,
        remote,
        ScreenshotOpts::default(),
    )
    .await
    .ok()?;
    let redacted = remote.is_none() && credential_window::is_credential_window_focused();
    let shot = if redacted {
        screenshot::redact_screenshot(shot).ok()?
    } else {
        shot
    };
    for (max_w, max_h) in THUMBNAIL_BOXES {
        let scaled = screenshot::downscale_encoded(shot.clone(), max_w, max_h).ok()?;
        if scaled.bytes.len() <= MAX_THUMBNAIL_B64_BYTES {
            return Some(ConsentThumbnail {
                bytes: scaled.bytes,
                width: scaled.width,
                height: scaled.height,
                redacted,
            });
        }
    }
    None
}

impl Enforcement {
    pub fn from_state(state: &AutomationState) -> Self {
        Self {
            execution: Some(state.handle.execution_control()),
            gate: state.gate.clone(),
            audit: state.audit.clone(),
            consent: state.consent.clone(),
            policy: state.policy.clone(),
            consent_event_sink: None,
        }
    }
}

/// Run `do_call` behind the full permission pipeline, drawing the enforcement
/// components from a managed `AutomationState`. Returns the typed
/// `AutomationError` (callers stringify for the Tauri boundary).
pub async fn run_gated<T, F, Fut>(
    app: Option<&AppHandle>,
    state: &AutomationState,
    gctx: GateContext,
    command: &str,
    do_call: F,
) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let admission = state.handle.execution_control().capture()?;
    let pipeline = Pipeline {
        app,
        gate: &state.gate,
        audit: &state.audit,
        consent: &state.consent,
        policy: &state.policy,
        desktops: Some(Desktops {
            local: &state.handle,
            sandboxes: &state.cua,
            screens: &state.virtual_display,
        }),
        consent_event_sink: None,
        admission: Some(&admission),
    };
    admission.scope(pipeline.run(gctx, command, do_call)).await
}

/// Same pipeline, driven by an owned [`Enforcement`] bundle — used by the
/// headless MCP proxy which holds Arc-clones rather than the managed state.
pub async fn run_gated_enf<T, F, Fut>(
    app: Option<&AppHandle>,
    enf: &Enforcement,
    gctx: GateContext,
    command: &str,
    do_call: F,
) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let admission = enf
        .execution
        .as_ref()
        .map(|execution| execution.capture())
        .transpose()?;
    let pipeline = Pipeline {
        app,
        gate: &enf.gate,
        audit: &enf.audit,
        consent: &enf.consent,
        policy: &enf.policy,
        desktops: None,
        consent_event_sink: enf.consent_event_sink.as_ref(),
        admission: admission.as_ref(),
    };
    match &admission {
        Some(admission) => admission.scope(pipeline.run(gctx, command, do_call)).await,
        None => pipeline.run(gctx, command, do_call).await,
    }
}

/// Identity of a driving call for loop detection: what was asked, and where.
///
/// Coordinates are included so that clicking the same wrong pixel repeatedly
/// is caught, while walking down a list — same command, moving target — is
/// not. Two calls only look identical when they really would have the same
/// effect.
fn rate_key(command: &str, target: &TargetMeta, gctx: &GateContext) -> RateKey {
    let signature = match &gctx.action {
        // Every action names a fresh revision, so the request itself never
        // repeats. Its text is hashed, not kept.
        Some(request) => {
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            gctx.remote.hash(&mut hasher);
            match &request.target {
                ActionTarget::Element { handle } => {
                    (&handle.session_id, &handle.fingerprint).hash(&mut hasher)
                }
                ActionTarget::Pixel { target } => {
                    (&target.session_id, target.point.x, target.point.y).hash(&mut hasher)
                }
            }
            serde_json::to_string(&request.action)
                .unwrap_or_default()
                .hash(&mut hasher);
            format!("{command}|{:016x}", hasher.finish())
        }
        None => format!(
            "{command}|{}|{}|{}|{}|{}",
            target.process_name.as_deref().unwrap_or(""),
            target.window_title.as_deref().unwrap_or(""),
            gctx.click_x.map(|v| v.to_string()).unwrap_or_default(),
            gctx.click_y.map(|v| v.to_string()).unwrap_or_default(),
            gctx.command_detail.as_deref().unwrap_or(""),
        ),
    };
    RateKey {
        surface: gctx.surface,
        plugin_id: gctx.plugin_id.clone(),
        session_key: gctx.session_key.clone(),
        signature,
    }
}

/// Commands that work on one application without saying which process it is.
fn finds_its_target(command: &str) -> bool {
    matches!(
        command,
        "get_app_state" | "perform_action" | "query_elements" | "expand_element" | "zoom"
    )
}

/// Commands that name what is on the desktop without working on any of it. The
/// rules leave out an entry, they do not refuse the call.
fn lists_targets(command: &str) -> bool {
    command == "list_apps"
}

/// The per-action policy, as an error the audit log can tell apart.
fn check_policy(policy: &PolicyState, facts: &ActionFacts<'_>) -> Result<()> {
    if policy.is_empty() {
        return Ok(());
    }
    match policy.evaluate(facts) {
        PolicyDecision::Allow => Ok(()),
        PolicyDecision::Deny { reason } => Err(AutomationError::PermissionDenied {
            reason: format!("{POLICY_DENY}{reason}"),
        }),
    }
}

/// The desktops a prompt can describe and show.
#[derive(Clone, Copy)]
struct Desktops<'a> {
    local: &'a AutomationHandle,
    sandboxes: &'a CuaSandboxRegistry,
    screens: &'a VirtualDisplayController,
}

impl Desktops<'_> {
    /// Whether the screen this call needs is free. Asked before a person is,
    /// so that nobody approves a call that cannot run.
    fn check_screen(&self, gctx: &GateContext, strict: bool, call: &Admission) -> Result<()> {
        if gctx.remote.is_some() {
            return Ok(());
        }
        if gctx.screen_off {
            let missing = if strict {
                Some("background window tools only work on the main screen")
            } else if self.local.session_engine().is_agent_desktop() {
                Some("the agent-desktop engine cannot use the virtual display")
            } else {
                None
            };
            if let Some(missing) = missing {
                return Err(AutomationError::PermissionDenied {
                    reason: format!(
                        "screen-off mode is on for this character, but {missing}. Nothing was \
                         done on the main screen."
                    ),
                });
            }
        }
        self.screens.check_free(call, gctx.screen_off)
    }

    async fn preview(
        &self,
        remote: Option<&str>,
        request: &ActionRequest,
    ) -> Result<ActionPreview> {
        match remote {
            None => self.local.preview_action(request.clone()).await,
            Some(id) => self
                .sandboxes
                .agent_view(id)
                .await?
                .looks()
                .sessions
                .preview_action(request)
                .map_err(map_session_error),
        }
    }
}

/// Time kept back between the last moment to answer and the moment the
/// observation expires, so that an approval in the last second still works.
const DELIVERY_MARGIN: Duration = Duration::from_secs(2);

/// One call's way through gate, consent, policy, execution and audit.
struct Pipeline<'a> {
    app: Option<&'a AppHandle>,
    gate: &'a PermissionGate,
    audit: &'a AuditRing,
    consent: &'a ConsentBroker,
    policy: &'a PolicyState,
    /// Absent for headless callers, which cannot show a prompt either.
    desktops: Option<Desktops<'a>>,
    consent_event_sink: Option<&'a ConsentEventSink>,
    admission: Option<&'a Admission>,
}

/// The audit row of one call. Exactly one is written, whichever way it ends.
struct AuditRow<'a> {
    app: Option<&'a AppHandle>,
    audit: &'a AuditRing,
    surface: Surface,
    plugin_id: Option<String>,
    command: &'a str,
    target: TargetMeta,
    action: Option<AuditAction>,
    started: Instant,
}

impl AuditRow<'_> {
    fn write(&self, decision: AuditDecision, reason: Option<String>, error: Option<String>) {
        let entry = self.audit.record(AuditEntry {
            id: String::new(),
            ts: now_ms(),
            surface: self.surface,
            plugin_id: self.plugin_id.clone(),
            command: self.command.to_string(),
            process_name: self.target.process_name.clone(),
            window_title: self.target.window_title.clone(),
            decision,
            reason,
            duration_ms: self.started.elapsed().as_millis() as u64,
            error,
            action: self.action.clone(),
        });
        if let Some(app) = self.app {
            emit_audit(app, &entry);
        }
    }

    fn deny(&self, error: AutomationError) -> AutomationError {
        self.write(
            AuditDecision::Deny,
            Some(match &error {
                AutomationError::UserDeclined => "user declined or timed out".into(),
                AutomationError::PermissionDenied { reason } if reason.starts_with(POLICY_DENY) => {
                    reason.clone()
                }
                other => other.to_string(),
            }),
            Some(err_to_string(&error)),
        );
        error
    }
}

/// Marks a refusal by the per-action policy, for the audit log's reader.
const POLICY_DENY: &str = "policy_deny: ";

impl Pipeline<'_> {
    /// The access rules for a call whose target the gate does not know. They are
    /// about this computer. A sandbox call only reports what it worked on.
    fn target_rule(&self, gctx: &GateContext) -> TargetRule {
        if gctx.remote.is_some() {
            return TargetRule::new(|_, _| Ok(()));
        }
        let (gate, policy) = (self.gate.clone(), self.policy.clone());
        let (surface, plugin_id) = (gctx.surface, gctx.plugin_id.clone());
        let target_url = gctx.target_url.clone();
        TargetRule::new(move |target, points| {
            if !gate.admits(surface, plugin_id.as_deref(), target) {
                return Err(AutomationError::WhitelistMiss);
            }
            if surface != Surface::ComputerUse {
                return Ok(());
            }
            let facts = |point: Option<&Point>| ActionFacts {
                process_name: target.process_name.as_deref(),
                window_title: target.window_title.as_deref(),
                target_url: target_url.as_deref(),
                click_x: point.map(|point| point.x),
                click_y: point.map(|point| point.y),
            };
            check_policy(&policy, &facts(None))?;
            points
                .iter()
                .try_for_each(|point| check_policy(&policy, &facts(Some(point))))
        })
    }

    async fn run<T, F, Fut>(&self, gctx: GateContext, command: &str, do_call: F) -> Result<T>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        let surface = gctx.surface;
        let strict_window = strict_window_command(command);
        let call = Call {
            command,
            surface,
            plugin_id: gctx.plugin_id.as_deref(),
            target: gctx.target(),
        };
        // Strict title metadata is only used for permission and policy evaluation.
        let target = if strict_window {
            TargetMeta::default()
        } else {
            call.target.clone()
        };
        let rate_key = rate_key(command, &target, &gctx);
        let mut row = AuditRow {
            app: self.app,
            audit: self.audit,
            surface,
            plugin_id: gctx.plugin_id.clone(),
            command,
            target,
            action: gctx
                .action
                .as_ref()
                .map(|request| AuditAction::requested(ActionVerb::of(&request.action))),
            started: Instant::now(),
        };

        let rule = self
            .admission
            .filter(|_| finds_its_target(command) || lists_targets(command))
            .map(|_| Arc::new(self.target_rule(&gctx)));
        let judged_by_worker = rule.is_some() && finds_its_target(command) && gctx.remote.is_none();

        // Both entry points of the local window picker are subject to T5.
        let policy_check = || -> Result<()> {
            if strict_window {
                // Normal policy denials can include a raw title or URL.
                if self.policy.allows_window(&gctx.facts()) {
                    Ok(())
                } else {
                    Err(AutomationError::PermissionDenied {
                        reason: format!("{POLICY_DENY}window target not allowed"),
                    })
                }
            } else if surface != Surface::ComputerUse || judged_by_worker {
                Ok(())
            } else {
                check_policy(self.policy, &gctx.facts())
            }
        };

        let initial = self.gate.evaluate(&call);
        let decision = match maybe_upgrade_to_consent(initial, gctx.force_tier, &call) {
            Decision::RequireConsent { .. } if strict_window && policy_check().is_err() => {
                Decision::Deny(AutomationError::PermissionDenied {
                    reason: "window target not allowed".into(),
                })
            }
            // Runaway-loop backstop. After the tier decision, so a call the
            // gate already refuses is not measured, and before consent, so a
            // looping agent cannot spend the operator's attention on 150
            // identical prompts. The permit itself is spent where the call runs.
            decision @ (Decision::Allow | Decision::RequireConsent { .. }) => {
                match self.gate.check_rate(call.kind(), &rate_key) {
                    Some(error) => Decision::Deny(error),
                    None => decision,
                }
            }
            denied => denied,
        };

        let local = self
            .desktops
            .zip(self.admission)
            .filter(|_| gctx.remote.is_none());
        let decision = match (decision, local) {
            (
                decision @ (Decision::Allow | Decision::RequireConsent { .. }),
                Some((desktops, call)),
            ) => match desktops.check_screen(&gctx, strict_window, call) {
                Ok(()) => decision,
                Err(error) => Decision::Deny(error),
            },
            (decision, _) => decision,
        };

        let approved_after = match decision {
            Decision::Deny(error) => return Err(row.deny(error)),
            Decision::Allow => None,
            Decision::RequireConsent { prompt } => {
                let asked = self
                    .ask(&gctx, &call, prompt, strict_window, rule.as_deref())
                    .await;
                if let Some(found) = rule.as_ref().and_then(|rule| rule.found()) {
                    row.target = found;
                }
                match asked {
                    Ok(waited) => Some(waited),
                    Err(error) => return Err(row.deny(error)),
                }
            }
        };

        if approved_after.is_some() {
            // Settings may change while consent is pending. In particular, an
            // emergency stop must fence a late approval before input.
            if let Decision::Deny(error) = self.gate.evaluate(&call) {
                return Err(row.deny(error));
            }
        }
        // Explicit consent does not bypass the per-action allowlist.
        if let Err(error) = policy_check() {
            return Err(row.deny(error));
        }
        // The person's thinking time was bounded by the prompt. The action
        // starts with a full budget of its own, in the same run and epoch.
        // A bound window keeps the admission its own checks are tied to.
        let renewed = match (self.admission, approved_after) {
            (Some(admission), Some(waited)) if !strict_window => {
                Some(admission.renewed(waited).map_err(|error| row.deny(error))?)
            }
            _ => None,
        };
        if let Err(error) = self.gate.spend_rate(call.kind(), &rate_key) {
            return Err(row.deny(error));
        }

        // From here to the end of the call, the screen it works on stays the
        // same. A sandbox has its own.
        let (admission, _screen) = match local {
            Some((desktops, call)) => {
                let call = renewed.as_ref().unwrap_or(call);
                let screen = desktops
                    .screens
                    .enter(call, gctx.screen_off)
                    .await
                    .map_err(|error| row.deny(error))?;
                let bound = gctx.screen_off.then(|| call.on_screen_off_display());
                (bound.or(renewed), Some(screen))
            }
            None => (renewed, None),
        };
        let admission = match (rule.clone(), self.admission) {
            (Some(rule), Some(original)) => Some(
                admission
                    .as_ref()
                    .unwrap_or(original)
                    .with_target_rule(rule),
            ),
            _ => admission,
        };
        let result = match admission {
            Some(admission) => admission.scope(do_call()).await,
            None => do_call().await,
        };
        let refused = rule.as_ref().is_some_and(|rule| rule.refused());
        if let Some(found) = rule.and_then(|rule| rule.found()) {
            row.target = found;
        }
        let result = match result {
            Err(error) if refused => return Err(row.deny(error)),
            result => result,
        };

        if let Some(action) = gctx.delivery.0.lock().take() {
            if action.saw_change() {
                self.gate.note_progress(&rate_key);
            }
            row.action = Some(AuditAction::delivered(row.action.take(), &action));
        }
        // The rules can also end an action between two inputs. What was sent by
        // then was let through.
        let nothing_sent = row.action.as_ref().map_or(true, |action| {
            matches!(action.outcome, None | Some(ActionOutcome::NotSent))
        });
        let (decision, reason) = match approved_after {
            _ if refused && nothing_sent => (
                AuditDecision::Deny,
                row.action.as_ref().and_then(|action| action.detail.clone()),
            ),
            Some(_) => (AuditDecision::Consent, Some("user consented".to_owned())),
            None => (AuditDecision::Allow, None),
        };
        row.write(
            decision,
            reason,
            result.as_ref().err().map(|error| {
                if strict_window {
                    "window operation failed".into()
                } else {
                    err_to_string(error)
                }
            }),
        );
        result
    }

    /// Put the call to a person. Returns how long they took to allow it, and an
    /// error for every other ending: declined, timed out, no longer worth
    /// asking, or stopped while the prompt was open.
    async fn ask(
        &self,
        gctx: &GateContext,
        call: &Call<'_>,
        mut prompt: ConsentPrompt,
        strict_window: bool,
        rule: Option<&TargetRule>,
    ) -> Result<Duration> {
        // The gate sees neither the payload nor the conversation.
        if prompt.command_detail.is_none() {
            prompt.command_detail = gctx.command_detail.clone();
        }
        if prompt.session_key.is_none() {
            prompt.session_key = gctx.session_key.clone();
        }
        let mut timeout = Duration::from_millis(self.gate.settings().consent_timeout_ms());

        // This branch never captures a thumbnail, creates a renderer prompt,
        // consults remembered grants, or falls back to a sink.
        if strict_window {
            prompt.window_title = None;
            let asked = Instant::now();
            let handle = self.desktops.map(|desktops| desktops.local);
            return if self.app.is_some()
                && request_window_consent(&prompt, handle, timeout.as_millis() as u64).await
            {
                Ok(asked.elapsed())
            } else {
                Err(AutomationError::UserDeclined)
            };
        }

        // A grant is for one application on one desktop, so both come first. The
        // rules do too: nobody is asked about a call they already forbid.
        let action = self.desktops.zip(gctx.action.as_ref());
        let preview = match action {
            Some((desktops, request)) => Some((
                desktops.preview(gctx.remote.as_deref(), request).await?,
                request,
            )),
            None => None,
        };
        prompt.desktop = gctx.remote.clone();
        if let Some((preview, _)) = &preview {
            let target = preview.target();
            prompt.process_name = target.process_name.clone();
            prompt.window_title = target.window_title.clone();
            if let Some(rule) = rule {
                rule.check(target, &preview.acts_at)?;
            }
        }
        // Nothing is captured for a call nobody has to look at.
        if self.consent.has_session_grant(&prompt) {
            return Ok(Duration::ZERO);
        }

        let mut details = ConsentDetails {
            remote: gctx.remote.is_some(),
            ..Default::default()
        };
        if let Some(desktops) = self.desktops {
            let mut expires = None;
            if let Some((preview, request)) = &preview {
                // An approval must not come after the observation it is
                // about has expired. The local backend checks an element
                // again before it acts, so only a bare point is bound to
                // the age of the picture it was read from.
                if gctx.remote.is_some() || matches!(request.target, ActionTarget::Pixel { .. }) {
                    expires =
                        Some(Instant::now() + preview.usable_for.saturating_sub(DELIVERY_MARGIN));
                }
                details.action = Some(ConsentAction::describe(&request.action, preview));
            }
            // Capture before prompting so the approver sees the screen as it
            // stands at decision time. A failed or oversized capture means a
            // text-only prompt, never a blocked action. Without the screen the
            // call will use, there is no picture to show yet.
            if wants_consent_thumbnail(gctx.surface)
                && (gctx.remote.is_some() || gctx.screen_off == desktops.screens.is_active())
            {
                details.thumbnail =
                    capture_consent_thumbnail(desktops, gctx.remote.as_deref()).await;
            }
            if let Some(expires) = expires {
                timeout = timeout.min(expires.saturating_duration_since(Instant::now()));
                if timeout < Duration::from_millis(MIN_CONSENT_TIMEOUT_MS) {
                    return Err(AutomationError::PermissionDenied {
                        reason: "the observation is too old to ask about this action; observe \
                                 the application again"
                            .into(),
                    });
                }
            }
        }

        let asked = Instant::now();
        let timeout_ms = timeout.as_millis() as u64;
        let answer = async {
            match (self.app, self.consent_event_sink) {
                (Some(app), _) => {
                    self.consent
                        .request_with_details(app.clone(), prompt, timeout_ms, details)
                        .await
                }
                (None, Some(sink)) => {
                    self.consent
                        .request_with_emitter(prompt, timeout_ms, Some(details), |event| {
                            sink(event)
                        })
                        .await
                }
                (None, None) => false,
            }
        };
        let revoked = async {
            match self.admission {
                Some(admission) => admission.revoked().await,
                None => std::future::pending().await,
            }
        };
        // Dropping the unanswered request takes the prompt off every device.
        let allowed = tokio::select! {
            biased;
            _ = revoked => false,
            allowed = answer => allowed,
        };
        if allowed {
            return Ok(asked.elapsed());
        }
        // The person did not decline a call that was stopped under them.
        if let Decision::Deny(error) = self.gate.evaluate(call) {
            return Err(error);
        }
        match self.admission.map(Admission::live) {
            Some(Err(_)) => Err(execution::refused()),
            _ => Err(AutomationError::UserDeclined),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::consent::ConsentRequestEvent;
    use crate::automation::permission::ConsentPrompt;
    use crate::automation::virtual_display::controller::tests::MockHandle;

    /// Mirror of `companion_api::ws::MAX_WS_FRAME_BYTES`. A consent frame that
    /// exceeds this is dropped by the transport, which puts us straight back in
    /// the "remote approver never sees the prompt" hole this path exists to fix.
    const WS_FRAME_CAP_BYTES: usize = 64 * 1024;

    fn worst_case_event() -> ConsentRequestEvent {
        ConsentRequestEvent {
            id: "b3f1c2a4-5d6e-4f70-8a91-2b3c4d5e6f70".into(),
            prompt: ConsentPrompt {
                command: "computer_use".into(),
                surface: Surface::ComputerUse,
                plugin_id: Some("cognia-computer-use".into()),
                process_name: Some("Some Very Long Application Name.app".into()),
                window_title: Some("x".repeat(512)),
                command_detail: Some("y".repeat(2048)),
                session_key: Some("z".repeat(128)),
                desktop: None,
            },
            timeout_ms: 90_000,
            one_shot: false,
            remote: true,
            action: Some(ConsentAction {
                verb: ActionVerb::SecondaryAction,
                app: "a".repeat(121),
                window_title: Some("w".repeat(121)),
                target: Some(crate::automation::consent::action::ConsentTarget {
                    role: Some("r".repeat(121)),
                    name: Some("n".repeat(121)),
                    within: Some("p".repeat(121)),
                    position: None,
                }),
                point: Some(Point { x: 1, y: 1 }),
                text_length: Some(1),
                keys: Some("k".repeat(121)),
                control_action: Some("c".repeat(121)),
            }),
            thumbnail: Some(ConsentThumbnail {
                // A thumbnail sitting exactly on the budget ceiling.
                bytes: "A".repeat(MAX_THUMBNAIL_B64_BYTES),
                width: 640,
                height: 400,
                redacted: false,
            }),
        }
    }

    #[test]
    fn consent_frame_with_max_thumbnail_fits_the_ws_cap() {
        let json = serde_json::to_string(&worst_case_event()).expect("event serializes");
        assert!(
            json.len() < WS_FRAME_CAP_BYTES,
            "consent frame is {} bytes, over the {} byte transport cap — the \
             remote prompt would be silently dropped",
            json.len(),
            WS_FRAME_CAP_BYTES
        );
    }

    /// Compile-time, not a test: the image budget must leave room for the
    /// prompt fields and JSON framing wrapped around it, and a regression here
    /// should fail the build rather than wait for someone to run the suite.
    const _: () = assert!(
        MAX_THUMBNAIL_B64_BYTES + 16 * 1024 <= WS_FRAME_CAP_BYTES,
        "thumbnail budget leaves under 16 KiB for the rest of the consent frame"
    );

    #[test]
    fn chat_copilot_consent_never_carries_a_screen_thumbnail() {
        assert!(!wants_consent_thumbnail(Surface::ChatCopilot));
        assert!(wants_consent_thumbnail(Surface::ComputerUse));
        assert!(wants_consent_thumbnail(Surface::Plugin));
    }

    /// The parts a pipeline borrows, with nothing configured.
    struct Rig {
        gate: PermissionGate,
        audit: AuditRing,
        consent: ConsentBroker,
        policy: PolicyState,
        sink: Option<ConsentEventSink>,
    }

    impl Rig {
        fn new(tier: Tier) -> Self {
            Self {
                gate: PermissionGate::new(super::super::permission::AutomationSettings {
                    enabled: true,
                    default_tier: tier,
                    ..Default::default()
                }),
                audit: AuditRing::new(),
                consent: ConsentBroker::new(),
                policy: PolicyState::default(),
                sink: None,
            }
        }

        /// Answers every prompt with yes and keeps what it was shown.
        fn approving(mut self) -> (Self, Arc<Mutex<Vec<ConsentRequestEvent>>>) {
            let shown = Arc::new(Mutex::new(Vec::new()));
            let (seen, broker) = (shown.clone(), self.consent.clone());
            self.sink = Some(Arc::new(move |event| {
                seen.lock().push(event.clone());
                broker.resolve_registered(&event.id, true, false, None);
                Ok(())
            }));
            (self, shown)
        }

        fn pipeline(&self) -> Pipeline<'_> {
            Pipeline {
                app: None,
                gate: &self.gate,
                audit: &self.audit,
                consent: &self.consent,
                policy: &self.policy,
                desktops: None,
                consent_event_sink: self.sink.as_ref(),
                admission: None,
            }
        }

        fn last_row(&self) -> AuditEntry {
            self.audit.snapshot().pop().expect("one row per call")
        }
    }

    fn inspector_call() -> GateContext {
        GateContext {
            process_name: Some("Fixture".into()),
            window_title: Some("confidential".into()),
            session_key: Some("inspector".into()),
            ..GateContext::new(Surface::Workflow)
        }
    }

    #[tokio::test]
    async fn strict_window_policy_also_checks_inspector_and_masks_its_deny() {
        let rig = Rig::new(Tier::Whitelist);
        rig.policy
            .set(super::super::policy::Policy {
                allowed_window_title_patterns: vec!["^allowed$".into()],
                ..Default::default()
            })
            .unwrap();
        let result = rig
            .pipeline()
            .run(inspector_call(), "perform_window_action", || async {
                Ok(())
            })
            .await;
        assert!(matches!(
            result,
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert!(!serde_json::to_string(&rig.audit.snapshot())
            .unwrap()
            .contains("confidential"));
        rig.policy
            .set(super::super::policy::Policy {
                allowed_url_patterns: vec![".*".into()],
                ..Default::default()
            })
            .unwrap();
        assert!(!rig.policy.allows_window(&ActionFacts {
            process_name: Some("Fixture"),
            ..Default::default()
        }));
    }

    #[tokio::test]
    async fn strict_window_does_not_emit_to_headless_approvers_or_record_titles() {
        let mut rig = Rig::new(Tier::Whitelist);
        rig.sink = Some(Arc::new(|_| panic!("sent strict local consent remotely")));
        let result = rig
            .pipeline()
            .run(inspector_call(), "read_window", || async { Ok(()) })
            .await;
        assert!(matches!(result, Err(AutomationError::UserDeclined)));
        assert!(rig.last_row().window_title.is_none());
        assert!(!serde_json::to_string(&rig.audit.snapshot())
            .unwrap()
            .contains("confidential"));
    }

    #[tokio::test]
    async fn approval_after_kill_switch_never_runs_the_action() {
        let mut rig = Rig::new(Tier::PerCall);
        let (gate, broker) = (rig.gate.clone(), rig.consent.clone());
        rig.sink = Some(Arc::new(move |event| {
            gate.engage_kill_switch();
            broker.resolve_registered(&event.id, true, false, None);
            Ok(())
        }));
        let result: Result<()> = rig
            .pipeline()
            .run(
                GateContext::new(Surface::Workflow),
                "perform_action",
                || async { panic!("ran after an emergency stop") },
            )
            .await;
        assert!(matches!(result, Err(AutomationError::KillSwitchActive)));
        assert_eq!(rig.last_row().decision, AuditDecision::Deny);
    }

    #[tokio::test]
    async fn a_list_of_applications_names_only_windows_the_rules_admit() {
        let rig = Rig::new(Tier::Whitelist);
        rig.gate.update(|settings| {
            settings.whitelist.window_title_patterns = vec!["Notes".into()];
        });
        let backend = super::super::worker::tests::StateFixtureBackend::default();
        backend.control.lock().show_windows(&["Notes", "Bank"]);
        let handle =
            super::super::worker::Worker::spawn(move || Box::new(backend.clone()) as Box<_>);
        let admission = handle.execution_control().admit(None, None, false).unwrap();
        let pipeline = Pipeline {
            admission: Some(&admission),
            ..rig.pipeline()
        };
        let apps = admission
            .scope(
                pipeline.run(GateContext::new(Surface::ComputerUse), "list_apps", || {
                    handle.list_apps()
                }),
            )
            .await
            .unwrap();
        let titles: Vec<_> = apps[0].windows.iter().map(|window| &window.title).collect();
        assert_eq!(titles, ["Notes"]);
        // The call was let through, and is not about one of those windows.
        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Allow);
        assert!(row.window_title.is_none() && row.process_name.is_none());
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn a_policy_refusal_is_marked_and_audited_once() {
        let rig = Rig::new(Tier::Whitelist);
        rig.policy
            .set(super::super::policy::Policy {
                allowed_process_names: vec!["Notes".into()],
                ..Default::default()
            })
            .unwrap();
        let call = GateContext {
            process_name: Some("Bank".into()),
            plugin_id: Some("plugin-x".into()),
            ..GateContext::new(Surface::ComputerUse)
        };
        let result: Result<()> = rig
            .pipeline()
            .run(call, "perform_action", || async {
                panic!("ran against the policy")
            })
            .await;
        assert!(result.is_err());
        assert_eq!(rig.audit.len(), 1);
        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Deny);
        assert_eq!(row.plugin_id.as_deref(), Some("plugin-x"));
        assert!(row.reason.unwrap().starts_with(POLICY_DENY));
        assert!(row.error.unwrap().contains(POLICY_DENY));
    }

    #[tokio::test]
    async fn thinking_time_does_not_use_up_the_time_the_action_needs() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        let control = execution::ExecutionControl::default();
        // Admitted so long ago that nothing of its budget is left.
        let admission = control.admit(None, None, false).unwrap().without_budget();
        assert!(admission.check().is_err());
        let pipeline = Pipeline {
            admission: Some(&admission),
            ..rig.pipeline()
        };
        let result = admission
            .scope(pipeline.run(
                GateContext::new(Surface::Workflow),
                "perform_action",
                || async { execution::check_call() },
            ))
            .await;
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(shown.lock().len(), 1);
        assert_eq!(rig.last_row().decision, AuditDecision::Consent);
    }

    #[tokio::test]
    async fn stopping_a_call_takes_its_prompt_back_and_is_not_a_decline() {
        let mut rig = Rig::new(Tier::PerCall);
        rig.sink = Some(Arc::new(|_| Ok(())));
        let control = execution::ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        for stop_everything in [false, true] {
            let (admission, _name) = call.named("one").unwrap();
            let pipeline = Pipeline {
                admission: Some(&admission),
                ..rig.pipeline()
            };
            let run = pipeline.run(
                GateContext::new(Surface::Workflow),
                "perform_action",
                || async { panic!("ran without an answer") },
            );
            let stop = async {
                while rig.consent.pending_requests().is_empty() {
                    tokio::task::yield_now().await;
                }
                if stop_everything {
                    rig.gate.engage_kill_switch();
                    control.stop();
                } else {
                    control.cancel_operation("one");
                }
            };
            let (result, ()): (Result<()>, ()) = tokio::join!(run, stop);
            assert!(
                match result {
                    Err(AutomationError::KillSwitchActive) => stop_everything,
                    Err(AutomationError::PermissionDenied { .. }) => !stop_everything,
                    _ => false,
                },
                "{stop_everything}"
            );
            assert!(rig.consent.pending_requests().is_empty());
            assert_eq!(rig.last_row().decision, AuditDecision::Deny);
        }
    }

    fn picture() -> String {
        use base64::Engine as _;
        let mut png = std::io::Cursor::new(Vec::new());
        xcap::image::RgbaImage::new(100, 80)
            .write_to(&mut png, xcap::image::ImageFormat::Png)
            .unwrap();
        base64::engine::general_purpose::STANDARD.encode(png.into_inner())
    }

    /// One sandbox desktop that answers in process and lists what it was asked.
    async fn sandbox() -> (CuaSandboxRegistry, Arc<Mutex<Vec<String>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let (seen, picture) = (calls.clone(), picture());
        let client = crate::cua_sandbox::remote_client::CuaRemoteClient::from_handler(Arc::new(
            move |request, _| {
                let command = request.command.clone();
                seen.lock().push(command.clone());
                let picture = picture.clone();
                Box::pin(async move {
                    Ok(match command.as_str() {
                        "screenshot" => serde_json::json!({ "image_data": picture }),
                        "get_accessibility_tree" => serde_json::json!({
                            "tree": {
                                "role": "desktop",
                                "title": "Desktop",
                                "bounds": { "x": 0, "y": 0, "width": 100, "height": 80 }
                            }
                        }),
                        _ => serde_json::json!({ "success": true }),
                    })
                })
            },
        ));
        let registry = CuaSandboxRegistry::default();
        registry.insert_test_client("box", client).await;
        (registry, calls)
    }

    async fn click_in(registry: &CuaSandboxRegistry) -> GateContext {
        use crate::automation::session::{ActionStrategy, PixelTarget, UiAction};
        let app = registry.remote_list_apps("box").await.unwrap().remove(0);
        let state = registry
            .remote_get_app_state(
                "box",
                "app-session".into(),
                "turn".into(),
                crate::automation::session::AppLocator::BundleId {
                    bundle_id: app.bundle_id.unwrap(),
                },
                Default::default(),
                super::super::permission::ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 0,
                    max_height: 0,
                },
            )
            .await
            .unwrap();
        GateContext {
            action: Some(ActionRequest {
                turn_token: state.turn_token.clone(),
                target: ActionTarget::Pixel {
                    target: PixelTarget {
                        session_id: state.session_id.clone(),
                        lineage_id: state.lineage_id.clone(),
                        revision: state.revision,
                        point: Point { x: 20, y: 30 },
                        screenshot_width: state.surface.pixel_width,
                        screenshot_height: state.surface.pixel_height,
                    },
                },
                action: UiAction::Click {
                    button: Some(MouseButton::Right),
                    count: None,
                },
                strategy: ActionStrategy::Pixel,
            }),
            remote: Some("box".into()),
            session_key: Some("chat".into()),
            ..GateContext::new(Surface::ComputerUse)
        }
    }

    fn local() -> AutomationHandle {
        super::super::worker::Worker::spawn(|| {
            Box::new(super::super::backend::StubBackend {
                platform: Platform::Unsupported,
            })
        })
    }

    fn screens() -> (MockHandle, VirtualDisplayController) {
        let mock = MockHandle::new();
        let builder = mock.clone();
        (
            mock,
            VirtualDisplayController::spawn(move || builder.driver(), None, None),
        )
    }

    /// Runs one call and tells whether it was bound to the virtual display.
    async fn run_on(
        rig: &Rig,
        screens: &VirtualDisplayController,
        admission: &Admission,
        gctx: GateContext,
        command: &str,
    ) -> Result<bool> {
        let (handle, registry) = (local(), CuaSandboxRegistry::default());
        let pipeline = Pipeline {
            desktops: Some(Desktops {
                local: &handle,
                sandboxes: &registry,
                screens,
            }),
            admission: Some(admission),
            ..rig.pipeline()
        };
        let control = admission.control();
        let result = admission
            .scope(pipeline.run(gctx, command, || async {
                Ok(control.capture()?.is_screen_off())
            }))
            .await;
        handle.shutdown().await;
        result
    }

    #[tokio::test]
    async fn a_screen_off_call_only_ever_runs_on_the_virtual_display() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        let (mock, screens) = screens();
        let control = execution::ExecutionControl::default();
        control.begin_run("run".into(), "chat".into(), "turn".into());
        let call = control.admit(Some("chat"), Some("turn"), true).unwrap();
        let screen_off = || GateContext {
            screen_off: true,
            ..GateContext::new(Surface::ComputerUse)
        };

        assert!(run_on(&rig, &screens, &call, screen_off(), "screenshot")
            .await
            .unwrap());
        assert!(mock.0.lock().acquired);

        // The person is not asked about a call that would need the main screen.
        shown.lock().clear();
        let window = GateContext {
            screen_off: true,
            ..inspector_call()
        };
        let main = GateContext::new(Surface::ComputerUse);
        for (gctx, command, expected) in [
            (window, "perform_window_action", "main screen"),
            (main, "screenshot", "another task"),
        ] {
            let refused = run_on(&rig, &screens, &call, gctx, command)
                .await
                .unwrap_err()
                .to_string();
            assert!(refused.contains(expected), "{refused}");
        }
        assert!(shown.lock().is_empty());
        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Deny);

        // Nor does it fall back when the display cannot be had.
        control.revoke_run("run");
        screens.release_for_session("chat");
        mock.0.lock().fail_acquire = true;
        control.begin_run("run".into(), "chat".into(), "next".into());
        let call = control.admit(Some("chat"), Some("next"), true).unwrap();
        let refused = run_on(&rig, &screens, &call, screen_off(), "screenshot")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            refused.contains("Nothing was done on the main screen"),
            "{refused}"
        );
    }

    #[tokio::test]
    async fn a_sandbox_call_leaves_the_screens_of_this_computer_alone() {
        let rig = Rig::new(Tier::Whitelist);
        let (mock, screens) = screens();
        let control = execution::ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        let gctx = GateContext {
            screen_off: true,
            remote: Some("sandbox".into()),
            ..GateContext::new(Surface::ComputerUse)
        };
        let _probe = screens.acquire_probe().unwrap();
        let bound = run_on(&rig, &screens, &call, gctx, "screenshot").await;
        assert!(!bound.unwrap());
        assert_eq!(mock.0.lock().acquire_calls, 1);
    }

    #[tokio::test]
    async fn a_sandbox_action_is_described_and_shown_from_the_sandbox() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        let (registry, calls) = sandbox().await;
        let handle = local();
        let (_, screens) = screens();
        let desktops = Desktops {
            local: &handle,
            sandboxes: &registry,
            screens: &screens,
        };
        let pipeline = Pipeline {
            desktops: Some(desktops),
            ..rig.pipeline()
        };
        let gctx = click_in(&registry).await;
        let (request, delivery) = (gctx.action.clone().unwrap(), gctx.delivery.clone());
        pipeline
            .run(gctx, "perform_action", || async {
                let result = registry
                    .remote_perform_action("box", request, "turn")
                    .await?;
                delivery.set(&result);
                Ok(())
            })
            .await
            .unwrap();

        let event = shown.lock().pop().unwrap();
        assert!(event.remote && !event.one_shot);
        let action = event.action.unwrap();
        assert_eq!(action.verb, ActionVerb::RightClick);
        assert_eq!(action.point, Some(Point { x: 20, y: 30 }));
        assert_eq!(action.target.unwrap().name.as_deref(), Some("Desktop"));
        // This computer cannot be captured at all here, so the picture can only
        // be the sandbox's.
        assert_eq!(event.thumbnail.unwrap().width, 100);
        // A bare point is only as good as the picture it was read from.
        assert!(event.timeout_ms <= 28_000, "{}", event.timeout_ms);

        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Consent);
        assert_eq!(
            serde_json::to_value(row.action).unwrap(),
            serde_json::json!({ "verb": "rightClick", "outcome": "sent" })
        );

        // A standing grant is looked up first: nothing is captured for a call
        // that nobody has to look at.
        let mut granted = event.prompt.clone();
        assert_eq!(granted.window_title.as_deref(), Some("Desktop"));
        granted.desktop = Some("box".into());
        for (desktop, prompts) in [
            (None, 1),
            (Some("other".to_owned()), 1),
            (Some("box".into()), 0),
        ] {
            let gctx = click_in(&registry).await;
            rig.consent.revoke_all();
            rig.consent.allow_for_test(&ConsentPrompt {
                desktop: desktop.clone(),
                ..granted.clone()
            });
            let before = calls.lock().len();
            pipeline
                .run(gctx, "perform_action", || async { Ok(()) })
                .await
                .unwrap();
            // A grant for this computer or for another sandbox is no answer.
            assert_eq!(shown.lock().drain(..).count(), prompts, "{desktop:?}");
            assert_eq!(calls.lock().len() == before, prompts == 0);
        }
        handle.shutdown().await;
    }

    /// A click on the fixture application, observed as `session`.
    async fn click_on_this_computer(handle: &AutomationHandle, session: &str) -> GateContext {
        use crate::automation::session::{ActionStrategy, UiAction};
        let state = handle
            .get_app_state(
                session.into(),
                "turn".into(),
                crate::automation::session::AppLocator::DisplayName {
                    display_name: "Notes".into(),
                },
                Default::default(),
                false,
                super::super::permission::ScreenshotScalingSettings {
                    enabled: false,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        GateContext {
            action: Some(ActionRequest {
                turn_token: state.turn_token.clone(),
                target: ActionTarget::Element {
                    handle: state.tree.nodes[0].handle.clone(),
                },
                action: UiAction::Click {
                    button: None,
                    count: None,
                },
                strategy: ActionStrategy::Auto,
            }),
            session_key: Some("chat".into()),
            ..GateContext::new(Surface::ComputerUse)
        }
    }

    #[tokio::test]
    async fn a_grant_covers_the_application_that_was_shown_and_no_other() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        let handle = super::super::worker::Worker::spawn(|| {
            Box::new(super::super::worker::tests::StateFixtureBackend::default())
        });
        let registry = CuaSandboxRegistry::default();
        let (_, screens) = screens();
        let admission = handle.execution_control().admit(None, None, false).unwrap();
        let pipeline = Pipeline {
            desktops: Some(Desktops {
                local: &handle,
                sandboxes: &registry,
                screens: &screens,
            }),
            admission: Some(&admission),
            ..rig.pipeline()
        };
        for (granted, prompts) in [(Some("Mail"), 1), (None, 1), (Some("Notes"), 0)] {
            rig.consent.revoke_all();
            rig.consent.allow_for_test(&ConsentPrompt {
                command: "perform_action".into(),
                surface: Surface::ComputerUse,
                plugin_id: None,
                process_name: granted.map(str::to_owned),
                window_title: None,
                command_detail: None,
                session_key: Some("chat".into()),
                desktop: None,
            });
            let gctx = click_on_this_computer(&handle, "grants").await;
            admission
                .scope(pipeline.run(gctx, "perform_action", || async { Ok(()) }))
                .await
                .unwrap();
            let asked: Vec<_> = shown.lock().drain(..).collect();
            assert_eq!(asked.len(), prompts, "{granted:?}");
            for event in asked {
                assert_eq!(event.prompt.process_name.as_deref(), Some("Notes"));
                assert_eq!(event.prompt.window_title.as_deref(), Some("Notes"));
            }
            // Asked or not, the log says where it happened.
            assert_eq!(rig.last_row().process_name.as_deref(), Some("Notes"));
        }
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn nobody_is_asked_about_an_application_the_rules_leave_out() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        rig.gate
            .update(|settings| settings.whitelist.process_names = vec!["WeChat".into()]);
        let handle = super::super::worker::Worker::spawn(|| {
            Box::new(super::super::worker::tests::StateFixtureBackend::default())
        });
        let registry = CuaSandboxRegistry::default();
        let (_, screens) = screens();
        let admission = handle.execution_control().admit(None, None, false).unwrap();
        let pipeline = Pipeline {
            desktops: Some(Desktops {
                local: &handle,
                sandboxes: &registry,
                screens: &screens,
            }),
            admission: Some(&admission),
            ..rig.pipeline()
        };
        let gctx = click_on_this_computer(&handle, "rules").await;
        let result: Result<()> = admission
            .scope(pipeline.run(gctx, "perform_action", || async {
                panic!("ran against the rules")
            }))
            .await;
        assert!(matches!(result, Err(AutomationError::WhitelistMiss)));
        assert!(shown.lock().is_empty());
        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Deny);
        assert_eq!(row.process_name.as_deref(), Some("Notes"));
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn an_action_the_rules_end_during_delivery_is_in_the_audit_log() {
        use crate::automation::session::{ActionStatus, DeliveryDisposition};
        let rig = Rig::new(Tier::Whitelist);
        rig.gate
            .update(|settings| settings.whitelist.process_names = vec!["Notes".into()]);
        let handle = local();
        let admission = handle.execution_control().admit(None, None, false).unwrap();
        let pipeline = Pipeline {
            admission: Some(&admission),
            ..rig.pipeline()
        };
        for (disposition, status, decision, outcome) in [
            (
                DeliveryDisposition::NotDelivered,
                ActionStatus::Refused,
                AuditDecision::Deny,
                ActionOutcome::NotSent,
            ),
            (
                DeliveryDisposition::Uncertain,
                ActionStatus::Unknown,
                AuditDecision::Allow,
                ActionOutcome::Uncertain,
            ),
        ] {
            let gctx = GateContext::new(Surface::ComputerUse);
            let delivery = gctx.delivery.clone();
            admission
                .scope(pipeline.run(gctx, "perform_action", || async {
                    let refusal = execution::check_call_target(TargetMeta {
                        process_name: Some("Bank".into()),
                        window_title: None,
                    });
                    delivery.set(&super::super::audit::tests::result(
                        Some(disposition),
                        status,
                        Some(&refusal.unwrap_err().to_string()),
                    ));
                    Ok(())
                }))
                .await
                .unwrap();
            let row = rig.last_row();
            assert_eq!(row.decision, decision);
            assert_eq!(row.process_name.as_deref(), Some("Bank"));
            let action = row.action.unwrap();
            assert_eq!(action.outcome, Some(outcome));
            assert!(action.detail.is_some());
        }
        assert_eq!(rig.audit.len(), 2);
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn nobody_is_asked_about_an_observation_that_can_no_longer_be_used() {
        let (rig, shown) = Rig::new(Tier::PerCall).approving();
        let (registry, _) = sandbox().await;
        let handle = local();
        let (_, screens) = screens();
        let pipeline = Pipeline {
            desktops: Some(Desktops {
                local: &handle,
                sandboxes: &registry,
                screens: &screens,
            }),
            ..rig.pipeline()
        };
        let mut gctx = click_in(&registry).await;
        gctx.action.as_mut().unwrap().turn_token = "used-up".into();
        let result: Result<()> = pipeline
            .run(gctx, "perform_action", || async {
                panic!("ran on an unusable observation")
            })
            .await;
        assert!(matches!(
            result,
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert!(shown.lock().is_empty());
        let row = rig.last_row();
        assert_eq!(row.decision, AuditDecision::Deny);
        assert_eq!(row.action.unwrap().verb, Some(ActionVerb::RightClick));
        handle.shutdown().await;
    }

    #[tokio::test]
    async fn the_loop_check_reads_the_action_and_not_its_name() {
        let (registry, _) = sandbox().await;
        let first = click_in(&registry).await;
        let again = click_in(&registry).await;
        let key = |gctx: &GateContext| rate_key("perform_action", &TargetMeta::default(), gctx);
        // A new observation for the same click is still the same click.
        assert_ne!(
            first.action.as_ref().unwrap().turn_token,
            again.action.as_ref().unwrap().turn_token
        );
        assert_eq!(key(&first), key(&again));

        let mut elsewhere = click_in(&registry).await;
        if let ActionTarget::Pixel { target } = &mut elsewhere.action.as_mut().unwrap().target {
            target.point.x += 1;
        }
        let mut typed = click_in(&registry).await;
        typed.action.as_mut().unwrap().action = crate::automation::session::UiAction::TypeText {
            text: "correct horse".into(),
        };
        for other in [elsewhere, typed] {
            assert_ne!(key(&first), key(&other));
            assert!(!key(&other).signature.contains("horse"));
        }
    }

    #[test]
    fn thumbnail_boxes_step_down_monotonically() {
        for pair in THUMBNAIL_BOXES.windows(2) {
            let (prev_w, prev_h) = pair[0];
            let (next_w, next_h) = pair[1];
            assert!(
                next_w < prev_w && next_h < prev_h,
                "fallback boxes must shrink, got {prev_w}x{prev_h} then {next_w}x{next_h}"
            );
        }
    }
}
