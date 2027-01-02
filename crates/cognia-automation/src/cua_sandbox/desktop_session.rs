//! Remote desktop observations reuse the local revision/token manager, but each
//! connection owns a distinct manager and input lock. Legacy computer-server
//! cannot attest individual windows: its one application is the whole desktop.

use super::{protocol, remote_client::CuaRemoteClient, CuaSandboxRegistry};
use crate::automation::{
    commands::now_ms,
    cua_route::REMOTE_TREE_MAX_DEPTH,
    execution,
    permission::ScreenshotScalingSettings,
    platform::shared::{screenshot::downscale_encoded, tree_shape::TreeCut},
    session::*,
    types::*,
};
use base64::Engine as _;
pub use cognia_remote_desktop::control::ControlLease;
use cognia_remote_desktop::{
    audit,
    control::{ControlError, ControlLeaseCore, FrameProof},
    sketch::{still_aims, FrameSketch},
};
use serde::Serialize;
use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Instant,
};

const LOCAL_PRINCIPAL: &str = "local-owner";
/// Every client-local viewer (Settings, the chat dock, a second window) is the
/// same principal. The bounded window covers a 7 Hz stream plus RPC viewers.
const LOCAL_FRAMES_PER_PRINCIPAL: usize = cognia_remote_desktop::frames::FRAME_PROOFS_PER_PRINCIPAL;
/// Agent sessions whose last look at one desktop is kept for the next action.
const MAX_OBSERVED: usize = 32;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlFrame {
    pub frame_id: String,
    pub fence: u64,
    pub expires_at: i64,
    pub screenshot: Screenshot,
}

#[derive(Default)]
pub(crate) struct DesktopPreemption {
    pub epoch: AtomicU64,
    pub pending: AtomicBool,
    pub notify: tokio::sync::Notify,
    /// Taken by an observer for its screenshot, which does not hold the
    /// desktop. The guest answers one request at a time, so without this a row
    /// of observers would stand before a person's input.
    pub observing: tokio::sync::Mutex<()>,
}

impl DesktopPreemption {
    /// Resolves once a person asks for the desktop.
    async fn requested(&self) {
        loop {
            let asked = self.notify.notified();
            if self.pending.load(Ordering::SeqCst) {
                return;
            }
            asked.await;
        }
    }

    /// One of the agent's own looks at the desktop. It changes nothing, so a
    /// person who takes over ends it instead of waiting for the answer.
    pub(super) async fn unless_taken_over<T>(
        &self,
        read: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.requested() => Err(AutomationError::PreemptedBeforeSend),
            read = read => read,
        }
    }
}

/// Lock at once, or let whoever holds it go first.
pub(super) async fn hold<T>(
    lock: &tokio::sync::Mutex<T>,
    yields: bool,
) -> Option<tokio::sync::MutexGuard<'_, T>> {
    if yields {
        lock.try_lock().ok()
    } else {
        Some(lock.lock().await)
    }
}

/// Cancellation must clear pending admission even while waiting for the mutex.
pub(crate) struct PendingTakeover(Arc<DesktopPreemption>);
impl PendingTakeover {
    pub(crate) fn begin(preempt: Arc<DesktopPreemption>) -> Result<Self> {
        preempt
            .pending
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| denied("sandbox desktop takeover is already pending"))?;
        preempt.epoch.fetch_add(1, Ordering::SeqCst);
        preempt.notify.notify_waiters();
        Ok(Self(preempt))
    }
}
impl Drop for PendingTakeover {
    fn drop(&mut self) {
        self.0.pending.store(false, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub(crate) struct RemoteDesktop {
    pub(crate) looks: AgentLooks,
    control: ControlLeaseCore,
    // Cancellation leaves quarantine resident until cleanup is confirmed.
    cleanup_unconfirmed: bool,
    // A Lume shell may intentionally retain detached work in its exclusive
    // execution group. Further Agent calls may continue, but human control
    // needs the VM Stop barrier first.
    pub(crate) retained_execution_group: bool,
    pub(crate) held_mouse_buttons: Vec<MouseButton>,
    pub(crate) held_keys: Vec<String>,
    pub(crate) preempt: Arc<DesktopPreemption>,
    pub(crate) agent_epoch: u64,
    pub(crate) target_id: String,
}

/// What agents were shown of one desktop and may act on.
#[derive(Default)]
pub(crate) struct AgentLooks {
    pub(crate) sessions: UiSessionManager,
    observed: Vec<Observed>,
    refused: Option<RefusedAim>,
    /// Managed desktops only: whose hand the looks were taken under.
    pub(super) epoch: u64,
}

/// What the frame behind an unused turn token showed.
struct Observed {
    session_id: String,
    turn_token: String,
    shown: Arc<FrameSketch>,
}

/// What the last refused action was aimed at and what was there instead.
struct RefusedAim {
    frames: [Arc<FrameSketch>; 2],
    at: Instant,
}

impl AgentLooks {
    /// Someone else had the desktop, or no longer has.
    pub(super) fn forget(&mut self) {
        self.end_looks();
        self.refused = None;
    }
    fn end_looks(&mut self) {
        self.sessions = UiSessionManager::default();
        self.observed.clear();
    }
    fn remember(&mut self, revision: &UiStateRevision, shown: Arc<FrameSketch>) {
        // A new look of a session ends its former token.
        self.observed
            .retain(|look| look.session_id != revision.session_id);
        if self.observed.len() >= MAX_OBSERVED {
            self.observed.remove(0);
        }
        self.observed.push(Observed {
            session_id: revision.session_id.clone(),
            turn_token: revision.turn_token.clone(),
            shown,
        });
    }
    fn shown_with(&self, turn_token: &str) -> Option<Arc<FrameSketch>> {
        self.observed
            .iter()
            .find(|look| look.turn_token == turn_token)
            .map(|look| look.shown.clone())
    }
    /// The agent looks once for each action, so what a refused action saw is
    /// kept: a place that changes again and again is moving, not replaced. That
    /// says nothing any more once the look after the refusal has expired too.
    fn require_same_target(
        &mut self,
        observed: Option<Arc<FrameSketch>>,
        current: Arc<FrameSketch>,
        targets: &[(i32, i32)],
    ) -> Result<()> {
        let earlier = self
            .refused
            .take()
            .filter(|refused| refused.at.elapsed() <= TURN_TOKEN_TTL);
        let Some(observed) = observed else {
            return Err(AutomationError::StaleElement);
        };
        let earlier: Vec<&FrameSketch> = earlier
            .iter()
            .flat_map(|refused| &refused.frames)
            .map(|look| &**look)
            .collect();
        if still_aims(&earlier, &observed, &current, targets) {
            return Ok(());
        }
        self.refused = Some(RefusedAim {
            frames: [observed, current],
            at: Instant::now(),
        });
        Err(AutomationError::StaleElement)
    }
}

/// An agent's looks at a desktop, held for one operation.
pub(crate) enum AgentView {
    /// A sandbox of this computer. Its client and its input state are at hand.
    Sandbox(tokio::sync::OwnedMutexGuard<RemoteDesktop>),
    /// A managed desktop. The Host checks the delegation, the generation and a
    /// person's control again with every operation it is asked for.
    Managed(tokio::sync::OwnedMutexGuard<AgentLooks>),
}
impl AgentView {
    pub(crate) fn looks(&mut self) -> &mut AgentLooks {
        match self {
            Self::Sandbox(desktop) => &mut desktop.looks,
            Self::Managed(looks) => looks,
        }
    }
}

fn denied(reason: impl Into<String>) -> AutomationError {
    AutomationError::PermissionDenied {
        reason: reason.into(),
    }
}
fn backend(message: impl Into<String>) -> AutomationError {
    AutomationError::BackendError {
        message: message.into(),
    }
}
/// Whether `error` comes from a check before the input was handed over. Any
/// other one can mean that only the answer was lost.
fn was_not_sent(error: &AutomationError) -> bool {
    matches!(
        error,
        AutomationError::PreemptedBeforeSend
            | AutomationError::PermissionDenied { .. }
            | AutomationError::UnsupportedPlatform
            | AutomationError::StaleElement
    )
}
fn session_error(error: SessionError) -> AutomationError {
    match error {
        SessionError::TurnTokenUnknown
        | SessionError::TurnTokenConsumed
        | SessionError::TurnTokenExpired
        | SessionError::TurnBindingMismatch => denied(error.to_string()),
        _ => AutomationError::StaleElement,
    }
}

impl RemoteDesktop {
    pub(crate) fn for_target(target_id: String, preempt: Arc<DesktopPreemption>) -> Self {
        Self {
            target_id,
            preempt,
            control: ControlLeaseCore::with_frame_limit(LOCAL_FRAMES_PER_PRINCIPAL),
            ..Self::default()
        }
    }
    pub(crate) fn current_fence(&self) -> u64 {
        self.control.fence
    }
    pub(crate) fn invalidate(&mut self) {
        self.looks.forget();
        self.control.invalidate();
    }
    fn audit(&self, kind: &str, decision: &str, fields: serde_json::Value) {
        audit::record_background(
            kind,
            "sandbox",
            &self.target_id,
            LOCAL_PRINCIPAL,
            decision,
            self.control.fence,
            fields,
        );
    }
    fn expire(&mut self) {
        if let Some(lease) = self.control.expire() {
            self.looks.forget();
            audit::record_background(
                "remote_desktop.lease.expire",
                "sandbox",
                &self.target_id,
                LOCAL_PRINCIPAL,
                "expired",
                lease.dto.fence,
                json!({}),
            );
        }
    }
    pub(crate) fn require_quiescent(&self) -> Result<()> {
        if self.cleanup_unconfirmed {
            return Err(denied("sandbox execution or input cleanup is unconfirmed; stop the sandbox successfully before starting or controlling it again"));
        }
        Ok(())
    }
    pub(crate) fn confirm_quiescence(&mut self) {
        self.cleanup_unconfirmed = false;
        self.retained_execution_group = false;
        self.held_mouse_buttons.clear();
        self.held_keys.clear();
    }
    pub(crate) fn begin_mutation(&mut self) {
        self.cleanup_unconfirmed = true;
    }
    pub(crate) fn finish_mutation<T>(&mut self, result: &Result<T>) {
        if holds_nothing(result) {
            self.cleanup_unconfirmed = false;
        }
    }
    pub(crate) async fn run_mutation<T>(
        &mut self,
        operation: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        self.begin_mutation();
        let result = operation.await;
        self.finish_mutation(&result);
        if result.is_err() && holds_nothing(&result) {
            self.audit("remote_desktop.agent.preempted", "preempted", json!({}));
        }
        result
    }
    pub(crate) fn agent_client(&self, client: &CuaRemoteClient) -> Arc<CuaRemoteClient> {
        let preempt = self.preempt.clone();
        let epoch = self.agent_epoch;
        client.fenced_preemptible(Arc::new(move || {
            preempt.epoch.load(Ordering::SeqCst) == epoch
        }))
    }
    pub(crate) fn require_agent(&mut self) -> Result<()> {
        self.require_quiescent()?;
        self.expire();
        if self.control.lease.is_some() || self.preempt.pending.load(Ordering::SeqCst) {
            return Err(denied(
                "sandbox desktop is under human control or takeover is pending",
            ));
        }
        Ok(())
    }
    // File transfer's existing token-only API remains compatible: the token is
    // still bound to this target and the current core fence and principal.
    pub(crate) fn require_controller(&mut self, token: &str) -> Result<()> {
        self.require_control_lease(token, self.control.fence)
    }
    pub(crate) fn controller_expiry(&self) -> Option<i64> {
        self.control
            .lease
            .as_ref()
            .map(|lease| lease.dto.expires_at)
    }
    pub(crate) fn require_control_lease(&mut self, token: &str, fence: u64) -> Result<()> {
        self.require_quiescent()?;
        self.expire();
        self.control
            .require_lease(LOCAL_PRINCIPAL, token, fence)
            .map_err(|_| {
                denied("sandbox control lease is absent, expired, or belongs to another controller")
            })
    }
    pub(crate) fn acquire(&mut self) -> Result<ControlLease> {
        self.require_quiescent()?;
        if self.retained_execution_group {
            return Err(denied("Lume may still have background Agent work; stop and reconnect the VM before taking human control"));
        }
        self.expire();
        if self.control.lease.is_some() {
            return Err(denied("sandbox desktop is already under human control"));
        }
        self.looks.forget();
        Ok(self.control.issue(LOCAL_PRINCIPAL, now_ms(), i64::MAX))
    }
}

pub fn desktop_application(connection_id: &str) -> ResolvedApplication {
    ResolvedApplication {
        bundle_id: Some(format!("cognia.sandbox.desktop:{connection_id}")),
        path: None,
        display_name: "Sandbox desktop (all applications)".into(),
        process_id: 0,
    }
}

fn require_desktop_locator(connection_id: &str, locator: &AppLocator) -> Result<()> {
    match locator {
        AppLocator::BundleId { bundle_id }
            if Some(bundle_id) == desktop_application(connection_id).bundle_id.as_ref() => Ok(()),
        _ => Err(backend("This remote backend exposes the full desktop only. Use the exact bundleId returned by list_apps; application launch and window-scoped capture are unavailable.")),
    }
}

/// Fully decode bounded frames before issuing coordinate/token surfaces. Header
/// dimensions alone do not prove that the renderer can consume the pixel data.
pub(crate) async fn capture(client: &CuaRemoteClient) -> Result<Screenshot> {
    observe(client).await.map(|look| look.screenshot)
}

/// One screenshot with its validated pixels and what an input compares.
pub(super) struct Look {
    pub screenshot: Screenshot,
    pub image: image::DynamicImage,
    pub shown: Arc<FrameSketch>,
}

fn sketch(image: &image::DynamicImage) -> FrameSketch {
    let (width, height) = (image.width(), image.height());
    match image {
        image::DynamicImage::ImageRgb8(pixels) => FrameSketch::new(width, height, 3, pixels),
        image::DynamicImage::ImageRgba8(pixels) => FrameSketch::new(width, height, 4, pixels),
        other => FrameSketch::new(width, height, 3, &other.to_rgb8()),
    }
}

pub(super) async fn observe(client: &CuaRemoteClient) -> Result<Look> {
    let response = client.call_simple(protocol::SCREENSHOT, json!({})).await?;
    let bytes = response
        .get("image_data")
        .and_then(|v| v.as_str())
        .ok_or_else(|| backend("cua screenshot returned no image_data"))?;
    let bytes = bytes
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(bytes);
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(backend("cua screenshot exceeds 64 MiB"));
    }
    decode(bytes.into()).await
}

/// Validate one encoded screenshot and keep its pixels.
pub(super) async fn decode(encoded_string: String) -> Result<Look> {
    // Run base64 + full pixel validation on the blocking pool so capture never
    // starves the Tokio async runtime while holding the desktop control lock.
    let look = tokio::task::spawn_blocking(move || {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&encoded_string)
            .map_err(|e| backend(format!("invalid cua screenshot: {e}")))?;
        let mut reader = xcap::image::ImageReader::new(std::io::Cursor::new(&decoded))
            .with_guessed_format()
            .map_err(|e| backend(e.to_string()))?;
        let encoded_format = reader.format();
        let format = match encoded_format {
            Some(xcap::image::ImageFormat::Png) => ImageFormat::Png,
            Some(xcap::image::ImageFormat::Jpeg) => ImageFormat::Jpeg,
            _ => return Err(backend("unsupported cua screenshot format")),
        };
        const MAX_DECODED_BYTES: u64 = 64 * 1024 * 1024;
        let mut limits = xcap::image::Limits::default();
        limits.max_image_width = Some(16384);
        limits.max_image_height = Some(16384);
        limits.max_alloc = Some(MAX_DECODED_BYTES);
        reader.limits(limits.clone());
        let (width, height) = reader
            .into_dimensions()
            .map_err(|e| backend(e.to_string()))?;
        if width == 0 || height == 0 || width > 16384 || height > 16384 {
            return Err(backend("invalid cua screenshot dimensions"));
        }
        // Bound renderer RGBA allocation even for highly compressed RGB/gray frames.
        if u64::from(width) * u64::from(height) * 4 > MAX_DECODED_BYTES {
            return Err(backend(
                "cua screenshot exceeds 64 MiB decoded pixel budget",
            ));
        }
        let mut reader = xcap::image::ImageReader::new(std::io::Cursor::new(&decoded));
        reader.set_format(encoded_format.expect("PNG/JPEG format was validated"));
        reader.limits(limits);
        let image = reader
            .decode()
            .map_err(|e| backend(format!("invalid cua screenshot pixels: {e}")))?;
        if image.width() != width || image.height() != height {
            return Err(backend("cua screenshot dimensions changed during decoding"));
        }
        let shown = Arc::new(sketch(&image));
        Ok((width, height, format, encoded_string, image, shown))
    })
    .await
    .map_err(|e| backend(format!("cua screenshot decode worker failed: {e}")))??;
    let (width, height, format, encoded_string, image, shown) = look;
    Ok(Look {
        screenshot: Screenshot {
            bytes: encoded_string,
            width,
            height,
            captured_at: now_ms(),
            format,
            source_width: None,
            source_height: None,
        },
        image,
        shown,
    })
}

/// The places that must still look the same when `action` goes out. Scrolling
/// itself moves what lies under the pointer, and keys have no place.
pub(super) fn aimed_points(point: Option<Point>, action: &UiAction) -> Vec<(i32, i32)> {
    let end = match action {
        UiAction::Drag { to, .. } => Some(*to),
        UiAction::Click { .. } => None,
        _ => return Vec::new(),
    };
    point
        .into_iter()
        .chain(end)
        .map(|point| (point.x, point.y))
        .collect()
}

impl CuaSandboxRegistry {
    pub async fn acquire_control(&self, id: &str, takeover: bool) -> Result<ControlLease> {
        let (slot, preempt) = self.desktop_slot(id).await;
        if !takeover {
            audit::record_background(
                "remote_desktop.lease.refused",
                "sandbox",
                id,
                LOCAL_PRINCIPAL,
                "takeover_required",
                0,
                json!({}),
            );
            return Err(denied(
                "sandbox desktop takeover must be explicitly requested",
            ));
        }
        let pending = PendingTakeover::begin(preempt)?;
        let mut desktop = slot.lock_owned().await;
        let result = async {
            desktop.require_quiescent()?;
            desktop.expire();
            if desktop.control.lease.is_some() {
                return Err(denied("sandbox desktop is already under human control"));
            }
            let client = self.client(id).await?;
            // Cleanup uses the unfenced client: takeover has revoked agent sends.
            let buttons = desktop.held_mouse_buttons.clone();
            let keys = desktop.held_keys.clone();
            if !buttons.is_empty() || !keys.is_empty() {
                desktop
                    .run_mutation(async {
                        for key in keys.iter().rev() {
                            client.call_simple("key_up", json!({"key": key})).await?;
                        }
                        for button in buttons.iter().rev() {
                            client
                                .call_simple("mouse_up", json!({"button": button_name(*button)}))
                                .await?;
                        }
                        Ok(())
                    })
                    .await?;
                desktop.held_keys.clear();
                desktop.held_mouse_buttons.clear();
            }
            capture(&client).await?;
            desktop.acquire()
        }
        .await;
        drop(pending);
        match &result {
            Ok(lease) => {
                desktop.audit("remote_desktop.lease.takeover", "allowed", json!({}));
                desktop.audit(
                    "remote_desktop.lease.acquire",
                    "allowed",
                    json!({"expires_at":lease.expires_at}),
                );
            }
            Err(_) => {
                desktop.audit("remote_desktop.lease.refused", "refused", json!({}));
                if desktop.cleanup_unconfirmed {
                    desktop.audit("remote_desktop.input.quarantined", "quarantined", json!({}));
                }
            }
        }
        result
    }
    pub async fn renew_control(&self, id: &str, token: &str, fence: u64) -> Result<ControlLease> {
        let mut desktop = self.desktop_guard(id).await;
        if let Err(error) = desktop.require_control_lease(token, fence) {
            desktop.audit("remote_desktop.lease.refused", "refused", json!({}));
            return Err(error);
        }
        let lease = desktop
            .control
            .renew(LOCAL_PRINCIPAL, token, fence, now_ms(), i64::MAX)
            .map_err(|_| denied("sandbox control lease expired"))?;
        desktop.audit(
            "remote_desktop.lease.renew",
            "allowed",
            json!({"expires_at":lease.expires_at}),
        );
        Ok(lease)
    }
    pub async fn release_control(&self, id: &str, token: &str, fence: u64) -> Result<()> {
        let mut desktop = self.desktop_guard(id).await;
        if let Err(error) = desktop.require_control_lease(token, fence) {
            desktop.audit("remote_desktop.lease.refused", "refused", json!({}));
            return Err(error);
        }
        // The stream controller goes first and must be confirmed gone; until
        // then the lease stays, so the agent cannot act beside a live human.
        self.stream_settle(id, fence).await?;
        desktop.audit("remote_desktop.lease.release", "allowed", json!({}));
        desktop.invalidate();
        Ok(())
    }
    pub async fn desktop_frame(&self, id: &str) -> Result<ControlFrame> {
        self.observe_desktop(id, false)
            .await?
            .map(|(frame, _, _)| frame)
            .ok_or_else(|| backend("sandbox desktop is busy"))
    }
    /// The stream's capture: skipped (busy) while input holds the desktop.
    pub(crate) async fn desktop_stream_frame(
        &self,
        id: &str,
    ) -> Result<Option<(ControlFrame, bool, image::DynamicImage)>> {
        self.observe_desktop(id, true).await
    }
    /// The desktop is not held during the screenshot, so a person who types,
    /// takes over or gives back waits for at most what is on the wire. What
    /// they did meanwhile ends this frame's right to authorize an input.
    async fn observe_desktop(
        &self,
        id: &str,
        yields: bool,
    ) -> Result<Option<(ControlFrame, bool, image::DynamicImage)>> {
        let (slot, preempt) = self.desktop_slot(id).await;
        let Some(_observing) = hold(&preempt.observing, yields).await else {
            return Ok(None);
        };
        let began = {
            let Some(mut desktop) = hold(&slot, yields).await else {
                return Ok(None);
            };
            desktop.expire();
            desktop.control.revision()
        };
        let look = observe(self.client(id).await?.as_ref()).await?;
        let Some(mut desktop) = hold(&slot, yields).await else {
            return Ok(None);
        };
        desktop.expire();
        let now = now_ms();
        let proof =
            match desktop
                .control
                .register_frame(LOCAL_PRINCIPAL, now, i64::MAX, look.shown, began)
            {
                Ok(proof) => proof,
                Err(ControlError::Overtaken) if yields => return Ok(None),
                // The picture is real and worth showing. An input that names it
                // is refused like one that names an expired frame.
                Err(ControlError::Overtaken) => FrameProof {
                    frame_id: uuid::Uuid::new_v4().to_string(),
                    fence: desktop.control.fence,
                    expires_at: now + cognia_remote_desktop::control::FRAME_MS,
                },
                Err(_) => return Err(denied("sandbox desktop frame limit reached")),
            };
        let human = desktop.control.status().lease.is_some();
        Ok(Some((
            ControlFrame {
                frame_id: proof.frame_id,
                fence: proof.fence,
                expires_at: proof.expires_at,
                screenshot: look.screenshot,
            },
            human,
            look.image,
        )))
    }
    pub async fn control_input(
        &self,
        id: &str,
        token: &str,
        fence: u64,
        frame_id: &str,
        point: Option<Point>,
        action: UiAction,
    ) -> Result<()> {
        let mut desktop = self.desktop_guard(id).await;
        let result = async {
            desktop.require_control_lease(token, fence)?;
            let frame = desktop
                .control
                .frame(LOCAL_PRINCIPAL, frame_id, fence)
                .map_err(|_| denied("sandbox desktop frame is stale or consumed"))?
                .clone();
            let (width, height) = frame.shown.dimensions();
            if let Some(point) = point {
                validate_point(point, width, height)?;
            }
            if let UiAction::Drag { to, .. } = &action {
                validate_point(*to, width, height)?;
            }
            validate_control_action(point, &action)?;
            let lease = desktop.control.lease.as_ref().expect("validated lease");
            let deadline = lease.deadline.min(frame.deadline);
            let epoch = lease.epoch;
            let revoked = desktop.control.revoked.clone();
            let client = self.client(id).await?;
            preflight(&client, &action)?;
            let current = observe(&client).await?.shown;
            desktop.require_control_lease(token, fence)?;
            if current.dimensions() != (width, height) || Instant::now() >= deadline {
                desktop.control.discard_frames();
                return Err(denied("sandbox desktop frame is stale or surface changed"));
            }
            let aimed = aimed_points(point, &action);
            if !desktop
                .control
                .still_aims(LOCAL_PRINCIPAL, &frame, &current, &aimed)
            {
                return Err(denied("sandbox desktop frame is stale or surface changed"));
            }
            desktop
                .control
                .take_frame(LOCAL_PRINCIPAL, frame_id, fence)
                .map_err(|_| denied("sandbox desktop frame is stale or consumed"))?;
            let client = client.fenced(Arc::new(move || {
                Instant::now() < deadline && revoked.load(Ordering::SeqCst) == epoch
            }));
            desktop
                .run_mutation(async {
                    tokio::time::timeout_at(
                        tokio::time::Instant::from_std(deadline),
                        deliver(&client, point, &action),
                    )
                    .await
                    .map_err(|_| backend("sandbox input deadline elapsed"))?
                })
                .await
        }
        .await;
        let (action_kind, count) = input_audit_fields(&action);
        desktop.audit(
            "remote_desktop.input",
            if result.is_ok() { "allowed" } else { "refused" },
            json!({"action_kind":action_kind,"count":count}),
        );
        if desktop.cleanup_unconfirmed {
            desktop.audit("remote_desktop.input.quarantined", "quarantined", json!({}));
        }
        result
    }
    pub async fn remote_list_apps(&self, id: &str) -> Result<Vec<ResolvedApplication>> {
        // The one entry is known without a picture. The desktop answered with
        // one before this client was handed out, and every look and action
        // takes its own.
        if let AgentView::Sandbox(_) = self.agent_view(id).await? {
            self.client(id).await?;
        }
        Ok(vec![desktop_application(id)])
    }
    pub async fn remote_get_app_state(
        &self,
        id: &str,
        session_id: String,
        turn_binding: String,
        locator: AppLocator,
        options: GetAppStateOptions,
        scaling: ScreenshotScalingSettings,
    ) -> Result<UiStateRevision> {
        require_desktop_locator(id, &locator)?;
        let whole = desktop_application(id).process_id;
        if options.window_id.is_some() || options.process_id.is_some_and(|id| id != whole) {
            return Err(backend(
                "This remote backend exposes the full desktop only, so no window or process of it \
                 can be chosen.",
            ));
        }
        let mut view = self.agent_view(id).await?;
        // Optional accessibility must never suppress pixel access. A tree that
        // cannot be read is an empty one that says so; no semantic refs invented.
        let (look, roots) = match &view {
            AgentView::Sandbox(desktop) => {
                let client = self.client(id).await?;
                desktop
                    .preempt
                    .unless_taken_over(async {
                        let look = observe(&client).await?;
                        let tree = client
                            .call_simple(protocol::ACCESSIBILITY_TREE, json!({}))
                            .await;
                        let roots = tree.ok().map(|tree| {
                            crate::automation::cua_route::flatten_a11y(
                                tree.get("tree")
                                    .or_else(|| tree.get("nodes"))
                                    .unwrap_or(&tree),
                                0,
                            )
                        });
                        Ok((look, roots))
                    })
                    .await?
            }
            AgentView::Managed(_) => {
                let look = self.managed_look(id).await?;
                let tree = Action::ReadTree {
                    root: None,
                    opts: TreeOpts::default(),
                };
                let roots = match self.managed_operation(id, tree).await {
                    Ok(ActionOutput::Tree(roots)) => Some(roots),
                    Err(AutomationError::PreemptedBeforeSend) => {
                        return Err(AutomationError::PreemptedBeforeSend)
                    }
                    _ => None,
                };
                (look, roots)
            }
        };
        let Look {
            screenshot: original,
            shown,
            ..
        } = look;
        let (width, height) = (original.width, original.height);
        let shot = if scaling.enabled {
            downscale_encoded(original.clone(), scaling.max_width, scaling.max_height)?
        } else {
            original.clone()
        };
        let unread = roots.is_none();
        let mut roots = roots.unwrap_or_default();
        let max_depth = options.max_depth.map_or(REMOTE_TREE_MAX_DEPTH, |depth| {
            depth.min(REMOTE_TREE_MAX_DEPTH)
        });
        let too_deep = limit_tree_depth(&mut roots, max_depth);
        let cut = if unread {
            Some(TreeCut::ReadFailed)
        } else {
            too_deep.then_some(TreeCut::DepthLimit)
        };
        let mut revision = view
            .looks()
            .sessions
            .record_state(CapturedUiState {
                session_id,
                turn_binding,
                app: desktop_application(id),
                input_focus: None,
                surface: UiSurface {
                    window_id: None,
                    display_id: Some(id.into()),
                    logical_bounds: Rect {
                        x: 0,
                        y: 0,
                        width: width as i32,
                        height: height as i32,
                    },
                    pixel_width: shot.width,
                    pixel_height: shot.height,
                    scale_factor: 1.0,
                    coordinate_space: CoordinateSpace::ScreenshotPixels,
                },
                zoom_source: ((width, height) != (shot.width, shot.height)).then_some(original),
                captured_at: shot.captured_at,
                screenshot: Some(shot),
                roots,
                cut,
                max_depth: options.max_depth,
                max_nodes: options.max_nodes,
                projection: options.projection,
            })
            .map_err(session_error)?;
        execution::check_call_target(target_meta(&revision.app, None))?;
        let looks = view.looks();
        if options.one_shot {
            looks
                .sessions
                .forget_sessions(std::slice::from_ref(&revision.session_id));
        } else {
            looks.remember(&revision, shown);
        }
        // The worker does this for the sessions of this computer.
        looks.sessions.prune();
        if options.disable_diff {
            revision.diff = None;
        }
        revision.screenshot_note = Some("Full sandbox desktop; window identity and semantic actions are unavailable. Use pixel actions.".into());
        Ok(revision)
    }
    pub async fn remote_query_elements(
        &self,
        id: &str,
        session: &str,
        lineage: &str,
        revision: u64,
        locator: &Locator,
        limit: usize,
    ) -> Result<Vec<UiTreeNode>> {
        self.agent_view(id)
            .await?
            .looks()
            .sessions
            .query_elements(session, lineage, revision, locator, limit)
            .map_err(session_error)
    }
    pub async fn remote_zoom(
        &self,
        id: &str,
        session: &str,
        lineage: &str,
        revision: u64,
        region: Rect,
    ) -> Result<ZoomedRegion> {
        self.agent_view(id)
            .await?
            .looks()
            .sessions
            .zoom_region(session, lineage, revision, region)
            .map_err(session_error)
    }
    pub async fn remote_expand(
        &self,
        id: &str,
        handle: &ElementHandle,
        token: Option<&str>,
        limit: usize,
    ) -> Result<ExpandedElements> {
        self.agent_view(id)
            .await?
            .looks()
            .sessions
            .expand_element(handle, token, limit)
            .map_err(session_error)
    }
    pub async fn remote_perform_action(
        &self,
        id: &str,
        request: ActionRequest,
        turn_binding: &str,
    ) -> Result<ActionResult> {
        let started = Instant::now();
        let mut view = self.agent_view(id).await?;
        if matches!(request.strategy, ActionStrategy::Semantic)
            || matches!(request.target, ActionTarget::Element { .. })
        {
            return Err(AutomationError::UnsupportedPlatform);
        }
        let looks = view.looks();
        let prepared = looks
            .sessions
            .prepare_action(&request, turn_binding)
            .map_err(session_error)?;
        execution::check_call_target(target_meta(&prepared.state.app, None))?;
        let observed = looks.shown_with(&request.turn_token);
        // Once an input can be submitted, no other observation may authorize
        // a follow-up action, even if this caller is cancelled during delivery.
        looks.end_looks();
        let mut action = request.action;
        if let UiAction::Drag { to, .. } = &mut action {
            *to = pixel_to_global_point(&prepared.state.surface, *to).map_err(session_error)?;
        }
        validate_action(prepared.point, &action)?;
        let aimed = aimed_points(prepared.point, &action);
        let delivery = match &mut view {
            AgentView::Sandbox(desktop) => {
                let client = self.client(id).await?;
                let current = desktop
                    .preempt
                    .unless_taken_over(observe(&client))
                    .await?
                    .shown;
                preflight(&client, &action)?;
                desktop
                    .looks
                    .require_same_target(observed, current, &aimed)?;
                let client = desktop.agent_client(&client);
                // Looking at the desktop took a round trip. A call that was
                // cancelled in the meantime sends nothing.
                execution::check_call()?;
                desktop
                    .run_mutation(deliver(&client, prepared.point, &action))
                    .await
            }
            AgentView::Managed(looks) => {
                let current = self.managed_look(id).await?.shown;
                looks.require_same_target(observed, current, &aimed)?;
                let action = managed_action(prepared.point, action)?;
                execution::check_call()?;
                self.managed_operation(id, action).await.map(|_| ())
            }
        };
        let (disposition, kind, message) = match delivery {
            Ok(()) => (
                DeliveryDisposition::Unverified,
                "remoteInputAcknowledged",
                "computer-server acknowledged synthetic input; observe again to verify its effect"
                    .to_owned(),
            ),
            Err(error) if was_not_sent(&error) => return Err(error),
            Err(error) => (
                DeliveryDisposition::Uncertain,
                "deliveryError",
                error.to_string(),
            ),
        };
        Ok(ActionResult {
            delivery: Some(ActionDelivery {
                engine: DeliveryEngine::Remote,
                disposition,
                mechanism: Some(ActionMethod::Synthetic),
                verification_scope: None,
                replay_allowed: false,
            }),
            status: ActionStatus::Unknown,
            method: Some(ActionMethod::Synthetic),
            before_revision: prepared.state.revision,
            after_revision: None,
            evidence: vec![ActionEvidence {
                kind: kind.into(),
                message,
                revision: Some(prepared.state.revision),
            }],
            policy_decision: ActionPolicyDecision {
                allowed: true,
                reason: None,
            },
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

/// The Host's own word for an action it delivers to a managed desktop.
fn managed_action(point: Option<Point>, action: UiAction) -> Result<Action> {
    let at = || point.ok_or_else(|| backend("remote pointer action requires a point"));
    Ok(match action {
        UiAction::Click { button, count } => {
            let Point { x, y } = at()?;
            Action::Click {
                target: ClickTarget::Point { x, y },
                opts: ClickOpts {
                    button,
                    count,
                    ..Default::default()
                },
            }
        }
        UiAction::Drag { to, opts } => Action::Drag {
            from: at()?,
            to,
            opts,
        },
        UiAction::Scroll { opts } => {
            let Point { x, y } = at()?;
            Action::Scroll {
                target: ScrollTarget::Point { x, y },
                opts,
            }
        }
        UiAction::PressKey { chord } => Action::Keys { chord },
        UiAction::TypeText { text } => Action::Type {
            text,
            opts: Default::default(),
        },
        _ => return Err(AutomationError::UnsupportedPlatform),
    })
}

/// Whether anything was cut off.
fn limit_tree_depth(nodes: &mut [ElementInfo], remaining: u32) -> bool {
    let mut cut = false;
    for node in nodes {
        if remaining == 0 {
            cut |= node
                .children
                .take()
                .is_some_and(|children| !children.is_empty());
        } else if let Some(children) = node.children.as_mut() {
            cut |= limit_tree_depth(children, remaining - 1);
        }
    }
    cut
}

pub(crate) fn validate_point(point: Point, width: u32, height: u32) -> Result<()> {
    if point.x < 0 || point.y < 0 || point.x as u32 >= width || point.y as u32 >= height {
        return Err(backend("remote input point is outside the desktop surface"));
    }
    Ok(())
}

pub(crate) fn validate_action(point: Option<Point>, action: &UiAction) -> Result<()> {
    match action {
        UiAction::Click { count, .. } => {
            if point.is_none() {
                return Err(backend("remote pointer action requires a point"));
            }
            if !(1..=3).contains(&count.unwrap_or(1)) {
                return Err(backend("click count must be between 1 and 3"));
            }
        }
        UiAction::Drag { .. } | UiAction::Scroll { .. } => {
            if point.is_none() {
                return Err(backend("remote pointer action requires a point"));
            }
        }
        UiAction::PressKey { chord } if chord.0.split('+').all(|key| key.trim().is_empty()) => {
            return Err(backend("key chord is empty"))
        }
        UiAction::PressKey { .. } | UiAction::TypeText { .. } => {}
        _ => return Err(AutomationError::UnsupportedPlatform),
    }
    Ok(())
}

pub(crate) fn input_audit_fields(action: &UiAction) -> (&'static str, usize) {
    match action {
        UiAction::Click { count, .. } => ("click", count.unwrap_or(1) as usize),
        UiAction::Drag { .. } => ("drag", 1),
        UiAction::Scroll { .. } => ("scroll", 1),
        UiAction::PressKey { chord } => (
            "key",
            chord.0.split('+').filter(|k| !k.trim().is_empty()).count(),
        ),
        UiAction::TypeText { text } => ("text", text.chars().count()),
        _ => ("key", 0),
    }
}
pub(super) fn validate_control_action(point: Option<Point>, action: &UiAction) -> Result<()> {
    if matches!(action, UiAction::Drag { opts, .. } if opts.duration_ms.unwrap_or(150) > 2_000 || opts.steps.unwrap_or(12) > 60)
        || matches!(action, UiAction::PressKey { chord } if chord.0.len() > 256)
        || matches!(action, UiAction::TypeText { text } if text.len() > 4096)
    {
        return Err(denied("sandbox desktop input limit exceeded"));
    }
    validate_action(point, action)
}

/// A person took over between two parts of a click, and the button is up again.
const CLICK_INTERRUPTED: &str = "the click was interrupted after it had begun";

/// The guest has already taken a press, so an error that says nothing was sent
/// is only true of the rest.
fn half_sent(error: AutomationError) -> AutomationError {
    match error {
        AutomationError::PreemptedBeforeSend => backend(CLICK_INTERRUPTED),
        error if was_not_sent(&error) => backend(format!("the click had already begun: {error}")),
        error => error,
    }
}

/// Whether the guest is known to hold no button or key after an input that
/// ended with `result`.
pub(crate) fn holds_nothing<T>(result: &Result<T>) -> bool {
    match result {
        Ok(_) | Err(AutomationError::PreemptedBeforeSend) => true,
        Err(AutomationError::BackendError { message }) => message == CLICK_INTERRUPTED,
        Err(_) => false,
    }
}

fn direct_click(button: MouseButton, count: u32) -> bool {
    button != MouseButton::Middle && (count == 1 || (button == MouseButton::Left && count == 2))
}

pub(crate) fn preflight(client: &CuaRemoteClient, action: &UiAction) -> Result<()> {
    match action {
        UiAction::Click { button, count } => {
            let button = button.unwrap_or(MouseButton::Left);
            if !direct_click(button, count.unwrap_or(1)) {
                for command in ["mouse_down", "mouse_up"] {
                    client.preflight(|| protocol::WsRequest {
                        command: command.into(),
                        params: json!({"button": button_name(button)}),
                    })?;
                }
            }
        }
        UiAction::Scroll { opts } => client.preflight(|| protocol::scroll_request(opts))?,
        _ => {}
    }
    Ok(())
}

pub(crate) async fn deliver(
    client: &CuaRemoteClient,
    point: Option<Point>,
    action: &UiAction,
) -> Result<()> {
    validate_action(point, action)?;
    let require_point = || point.ok_or_else(|| backend("remote pointer action requires a point"));
    match action {
        UiAction::Click { button, count } => {
            let point = require_point()?;
            let button = button.unwrap_or(MouseButton::Left);
            let count = count.unwrap_or(1);
            if count == 0 || count > 3 {
                return Err(backend("click count must be between 1 and 3"));
            }
            if direct_click(button, count) {
                client
                    .call(protocol::click_request(point, button, count))
                    .await?;
            } else {
                client.call(protocol::move_request(point)).await?;
                for press in 0..count {
                    client
                        .call_simple("mouse_down", json!({"button": button_name(button)}))
                        .await
                        .map_err(|error| if press == 0 { error } else { half_sent(error) })?;
                    let released = client
                        .call_simple("mouse_up", json!({"button": button_name(button)}))
                        .await;
                    if matches!(&released, Err(AutomationError::PreemptedBeforeSend)) {
                        client
                            .unfenced()
                            .call_simple("mouse_up", json!({"button": button_name(button)}))
                            .await?;
                    }
                    released.map_err(half_sent)?;
                }
            }
        }
        UiAction::Drag { to, opts } => {
            client
                .call(protocol::drag_request(
                    require_point()?,
                    *to,
                    opts.button.unwrap_or(MouseButton::Left),
                    opts.duration_ms.unwrap_or(150) as f64 / 1000.0,
                ))
                .await?;
        }
        UiAction::Scroll { opts } => {
            client
                .call(protocol::move_request(require_point()?))
                .await?;
            client.call(protocol::scroll_request(opts)).await?;
        }
        UiAction::PressKey { chord } => {
            client.call(protocol::keys_request(chord)).await?;
        }
        UiAction::TypeText { text } => {
            client.call(protocol::type_text_request(text)).await?;
        }
        _ => return Err(AutomationError::UnsupportedPlatform),
    }
    Ok(())
}
pub(crate) fn button_name(button: MouseButton) -> &'static str {
    match button {
        MouseButton::Left => "left",
        MouseButton::Right => "right",
        MouseButton::Middle => "middle",
    }
}

/// A guest whose screen a test draws.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    pub const GREY: [u8; 3] = [200, 200, 200];
    /// A rectangle `(x, y, width, height)` of one color.
    pub type Shape = ((u32, u32, u32, u32), [u8; 3]);

    pub fn screen(width: u32, height: u32, shapes: &[Shape]) -> image::RgbImage {
        image::RgbImage::from_fn(width, height, |x, y| {
            let shape = shapes.iter().rev().find(|((left, top, wide, high), _)| {
                (*left..left + wide).contains(&x) && (*top..top + high).contains(&y)
            });
            image::Rgb(shape.map_or(GREY, |(_, color)| *color))
        })
    }

    #[derive(Default)]
    pub struct DrawnGuest {
        /// Every command but the screenshots.
        pub sent: std::sync::Mutex<Vec<String>>,
        pub shots: AtomicUsize,
        /// While a test holds this, a screenshot that was asked for hangs.
        pub shutter: tokio::sync::Mutex<()>,
    }
    impl DrawnGuest {
        pub fn sent(&self) -> Vec<String> {
            self.sent.lock().unwrap().clone()
        }
        pub fn shots(&self) -> usize {
            self.shots.load(Ordering::SeqCst)
        }
        pub async fn asked_for(&self, shots: usize) {
            let asked = async {
                while self.shots() < shots {
                    tokio::task::yield_now().await;
                }
            };
            tokio::time::timeout(std::time::Duration::from_secs(5), asked)
                .await
                .expect("the guest was not asked for a screenshot");
        }
    }

    /// What an agent asks for before it acts, at full size.
    pub async fn look(registry: &CuaSandboxRegistry, id: &str) -> Result<UiStateRevision> {
        let bundle_id = desktop_application(id).bundle_id.unwrap();
        registry
            .remote_get_app_state(
                id,
                "session".into(),
                "turn".into(),
                AppLocator::BundleId { bundle_id },
                GetAppStateOptions::default(),
                ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 100,
                    max_height: 80,
                },
            )
            .await
    }

    /// A left click at (20, 30) of what the agent saw.
    pub fn pixel_action(revision: &UiStateRevision) -> ActionRequest {
        ActionRequest {
            turn_token: revision.turn_token.clone(),
            strategy: ActionStrategy::Pixel,
            target: ActionTarget::Pixel {
                target: PixelTarget {
                    session_id: revision.session_id.clone(),
                    lineage_id: revision.lineage_id.clone(),
                    revision: revision.revision,
                    point: Point { x: 20, y: 30 },
                    screenshot_width: revision.surface.pixel_width,
                    screenshot_height: revision.surface.pixel_height,
                },
            },
            action: UiAction::Click {
                button: None,
                count: None,
            },
        }
    }

    /// `draw` gets the number of the screenshot, counted from zero.
    pub fn drawn_guest(
        draw: impl Fn(usize) -> image::RgbImage + Send + Sync + 'static,
    ) -> (Arc<CuaRemoteClient>, Arc<DrawnGuest>) {
        let guest = Arc::new(DrawnGuest::default());
        let (seen, draw) = (guest.clone(), Arc::new(draw));
        let client = CuaRemoteClient::from_handler(Arc::new(move |request, _| {
            let (guest, draw) = (seen.clone(), draw.clone());
            Box::pin(async move {
                if request.command != protocol::SCREENSHOT {
                    if request.command != protocol::ACCESSIBILITY_TREE {
                        guest.sent.lock().unwrap().push(request.command);
                    }
                    return Ok(json!({ "success": true, "tree": { "role": "desktop" } }));
                }
                let shot = guest.shots.fetch_add(1, Ordering::SeqCst);
                drop(guest.shutter.lock().await);
                let mut png = std::io::Cursor::new(Vec::new());
                draw(shot)
                    .write_to(&mut png, image::ImageFormat::Png)
                    .unwrap();
                let data = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
                Ok(json!({ "image_data": data }))
            })
        }));
        (client, guest)
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{drawn_guest, look, pixel_action, screen, DrawnGuest, Shape};
    use super::*;
    use std::time::Duration;

    async fn drawn_registry(
        draw: impl Fn(usize) -> image::RgbImage + Send + Sync + 'static,
    ) -> (CuaSandboxRegistry, Arc<DrawnGuest>) {
        let (client, guest) = drawn_guest(draw);
        let registry = CuaSandboxRegistry::default();
        registry.insert_test_client("a", client).await;
        (registry, guest)
    }

    const CLICK: UiAction = UiAction::Click {
        button: None,
        count: None,
    };
    /// Around the point [`pixel_action`] aims at.
    const BUTTON: Shape = ((0, 16, 60, 28), [0, 30, 210]);

    fn is_stale(result: Result<()>) -> bool {
        matches!(result, Err(AutomationError::PermissionDenied { reason })
            if reason == "sandbox desktop frame is stale or surface changed")
    }

    #[tokio::test]
    async fn an_input_goes_out_only_while_its_target_looks_as_it_did_when_it_was_aimed_at() {
        const REPLACED: Shape = ((0, 16, 60, 28), [210, 20, 0]);
        const CLOCK: Shape = ((80, 0, 20, 8), [0, 0, 0]);
        for (width, shapes, sent) in [
            (100, vec![BUTTON], 1),
            (100, vec![BUTTON, CLOCK], 1),
            (100, vec![REPLACED], 0),
            (101, vec![BUTTON], 0),
        ] {
            for human in [true, false] {
                let after = screen(width, 80, &shapes);
                // The human path also proves readiness when it takes control.
                let observed = if human { 2 } else { 1 };
                let (registry, guest) = drawn_registry(move |shot| {
                    if shot < observed {
                        screen(100, 80, &[BUTTON])
                    } else {
                        after.clone()
                    }
                })
                .await;
                let refused = if human {
                    let lease = registry.acquire_control("a", true).await.unwrap();
                    let frame = registry.desktop_frame("a").await.unwrap();
                    let point = Some(Point { x: 20, y: 30 });
                    let result = registry
                        .control_input(
                            "a",
                            &lease.token,
                            lease.fence,
                            &frame.frame_id,
                            point,
                            CLICK,
                        )
                        .await;
                    // A refused click leaves the person in control.
                    registry
                        .renew_control("a", &lease.token, lease.fence)
                        .await
                        .unwrap();
                    is_stale(result)
                } else {
                    let state = observe(&registry).await;
                    let result = registry
                        .remote_perform_action("a", pixel_action(&state), "turn")
                        .await;
                    // Nothing was sent, so the next look may act again.
                    observe(&registry).await;
                    matches!(result, Err(AutomationError::StaleElement))
                };
                assert_eq!(refused, sent == 0, "human {human}, {shapes:?}");
                // One look, one check and nothing more.
                let looks = guest.shots() - usize::from(!human);
                assert_eq!(looks, observed + 1);
                assert_eq!(guest.sent().len(), sent, "human {human}, {shapes:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_drag_needs_both_ends_and_a_scroll_or_a_key_needs_none() {
        const END: Shape = ((60, 56, 40, 24), [0, 0, 0]);
        let drag = UiAction::Drag {
            to: Point { x: 80, y: 70 },
            opts: Default::default(),
        };
        let scroll = UiAction::Scroll {
            opts: ScrollOpts { dx: 0, dy: 1 },
        };
        let key = UiAction::TypeText { text: "a".into() };
        let point = Some(Point { x: 5, y: 10 });
        for (action, point, goes_out) in [
            (CLICK, point, true),
            (drag, point, false),
            (scroll, Some(Point { x: 80, y: 70 }), true),
            (key, None, true),
        ] {
            let (registry, guest) =
                drawn_registry(|shot| screen(100, 80, if shot < 2 { &[] } else { &[END] })).await;
            let lease = registry.acquire_control("a", true).await.unwrap();
            let frame = registry.desktop_frame("a").await.unwrap();
            let result = registry
                .control_input(
                    "a",
                    &lease.token,
                    lease.fence,
                    &frame.frame_id,
                    point,
                    action.clone(),
                )
                .await;
            assert_eq!(result.is_ok(), goes_out, "{action:?}");
            assert_eq!(!guest.sent().is_empty(), goes_out, "{action:?}");
        }
    }

    #[tokio::test]
    async fn an_agent_can_click_a_playing_video_after_one_more_look() {
        let (registry, guest) = drawn_registry(|shot| {
            screen(100, 80, &[((0, 0, 100, 80), [(shot * 40 % 256) as u8; 3])])
        })
        .await;
        for goes_out in [false, true] {
            let state = observe(&registry).await;
            let result = registry
                .remote_perform_action("a", pixel_action(&state), "turn")
                .await;
            assert_eq!(result.is_ok(), goes_out);
        }
        assert_eq!(guest.sent(), ["left_click"]);
    }

    #[tokio::test]
    async fn an_old_refusal_does_not_make_a_changed_target_a_moving_one() {
        // Every look shows something else at the target.
        let drawn = |shot: usize| screen(100, 80, &[((0, 16, 60, 28), [(shot * 40) as u8, 0, 0])]);
        for expired in [false, true] {
            let (registry, _) = drawn_registry(drawn).await;
            let state = observe(&registry).await;
            let refused = registry
                .remote_perform_action("a", pixel_action(&state), "turn")
                .await;
            assert!(matches!(refused, Err(AutomationError::StaleElement)));
            if expired {
                let mut desktop = registry.desktop_guard("a").await;
                desktop.looks.refused.as_mut().unwrap().at -=
                    TURN_TOKEN_TTL + Duration::from_secs(1);
            }
            let state = observe(&registry).await;
            let result = registry
                .remote_perform_action("a", pixel_action(&state), "turn")
                .await;
            assert_eq!(result.is_err(), expired);
        }
    }

    /// A guest whose answer to `command` is the error `lost`.
    async fn failing_registry(command: &'static str) -> (CuaSandboxRegistry, Arc<DrawnGuest>) {
        let (inner, guest) = drawn_guest(|_| screen(100, 80, &[]));
        let client = CuaRemoteClient::from_handler(Arc::new(move |request, _| {
            let inner = inner.clone();
            Box::pin(async move {
                let failed = request.command == command;
                let answer = inner.call(request).await?;
                if failed {
                    return Err(backend("lost"));
                }
                Ok(answer)
            })
        }));
        let registry = CuaSandboxRegistry::default();
        registry.insert_test_client("a", client).await;
        (registry, guest)
    }

    #[tokio::test]
    async fn an_input_whose_answer_was_lost_is_uncertain_and_not_a_failure() {
        let (registry, guest) = failing_registry("left_click").await;
        let state = observe(&registry).await;
        let result = registry
            .remote_perform_action("a", pixel_action(&state), "turn")
            .await
            .unwrap();
        assert_eq!(guest.sent(), ["left_click"]);
        assert_eq!(result.status, ActionStatus::Unknown);
        let delivery = result.delivery.unwrap();
        assert_eq!(delivery.disposition, DeliveryDisposition::Uncertain);
        assert!(!delivery.replay_allowed);
        assert_eq!(result.evidence[0].kind, "deliveryError");
        assert!(result.evidence[0].message.contains("lost"));
        // Nothing goes out after it until the sandbox is known to be quiet.
        assert!(look(&registry, "a").await.is_err());
    }

    #[tokio::test]
    async fn a_tree_that_could_not_be_read_is_not_an_empty_one() {
        let (registry, _) = failing_registry(protocol::ACCESSIBILITY_TREE).await;
        let state = look(&registry, "a").await.unwrap();
        assert!(state.screenshot.is_some());
        assert_eq!(state.tree.total_nodes, 0);
        assert!(state.tree.truncated);
        assert_eq!(state.truncation[0].reason, "readFailed");
        let (registry, _) = drawn_registry(|_| screen(100, 80, &[])).await;
        let state = look(&registry, "a").await.unwrap();
        assert!(!state.tree.truncated && state.truncation.is_empty());
    }

    #[tokio::test]
    async fn a_look_that_was_only_asked_for_once_is_not_kept() {
        let (registry, _) = drawn_registry(|_| screen(100, 80, &[])).await;
        let bundle_id = desktop_application("a").bundle_id.unwrap();
        for (one_shot, kept) in [(false, true), (true, false)] {
            registry
                .remote_get_app_state(
                    "a",
                    "once".into(),
                    "turn".into(),
                    AppLocator::BundleId {
                        bundle_id: bundle_id.clone(),
                    },
                    GetAppStateOptions {
                        one_shot,
                        ..Default::default()
                    },
                    ScreenshotScalingSettings {
                        enabled: false,
                        max_width: 0,
                        max_height: 0,
                    },
                )
                .await
                .unwrap();
            let desktop = registry.desktop_guard("a").await;
            assert_eq!(desktop.looks.sessions.holds("once"), kept);
        }
    }

    #[tokio::test]
    async fn a_person_does_not_wait_for_the_agents_own_look() {
        let (registry, guest) = drawn_registry(|_| screen(100, 80, &[])).await;
        let shutter = guest.shutter.lock().await;
        let agent = registry.clone();
        let look = tokio::spawn(async move { look(&agent, "a").await });
        guest.asked_for(1).await;
        let person = registry.clone();
        let takeover = tokio::spawn(async move { person.acquire_control("a", true).await });
        // The guest has not answered the agent, which stands back all the same.
        let look = tokio::time::timeout(Duration::from_secs(1), look)
            .await
            .expect("the agent kept the desktop for its screenshot")
            .unwrap();
        assert!(matches!(look, Err(AutomationError::PreemptedBeforeSend)));
        drop(shutter);
        takeover.await.unwrap().unwrap();
        assert!(guest.sent().is_empty());
    }

    #[tokio::test]
    async fn a_window_of_a_sandbox_is_refused_and_not_ignored() {
        let (registry, guest) = drawn_registry(|_| screen(100, 80, &[])).await;
        let app = registry.remote_list_apps("a").await.unwrap().remove(0);
        for (process_id, window_id, seen) in [
            (Some(app.process_id), None, true),
            (Some(7), None, false),
            (Some(app.process_id), Some(1), false),
            (None, Some(1), false),
        ] {
            let shots = guest.shots();
            let look = registry
                .remote_get_app_state(
                    "a",
                    "session".into(),
                    "turn".into(),
                    AppLocator::BundleId {
                        bundle_id: app.bundle_id.clone().unwrap(),
                    },
                    GetAppStateOptions {
                        process_id,
                        window_id,
                        ..Default::default()
                    },
                    ScreenshotScalingSettings {
                        enabled: false,
                        max_width: 100,
                        max_height: 80,
                    },
                )
                .await;
            assert_eq!(look.is_ok(), seen);
            assert_eq!(guest.shots(), shots + usize::from(seen));
        }
    }

    #[tokio::test]
    async fn listing_the_one_application_takes_no_screenshot() {
        let (registry, guest) = drawn_registry(|_| screen(100, 80, &[])).await;
        let apps = registry.remote_list_apps("a").await.unwrap();
        assert_eq!(apps, [desktop_application("a")]);
        assert_eq!(guest.shots(), 0);
        registry.acquire_control("a", true).await.unwrap();
        assert!(registry.remote_list_apps("a").await.is_err());
    }

    #[tokio::test]
    async fn a_person_does_not_wait_for_an_observers_screenshot() {
        for stream in [false, true] {
            let (registry, guest) = drawn_registry(|_| screen(100, 80, &[])).await;
            let lease = registry.acquire_control("a", true).await.unwrap();
            let shutter = guest.shutter.lock().await;
            let observer = registry.clone();
            let look = tokio::spawn(async move {
                if stream {
                    let look = observer.desktop_stream_frame("a").await.unwrap();
                    look.map(|(frame, _, _)| frame)
                } else {
                    Some(observer.desktop_frame("a").await.unwrap())
                }
            });
            guest.asked_for(2).await;
            // A second stream tick stands back instead of queueing a request.
            assert!(registry.desktop_stream_frame("a").await.unwrap().is_none());
            let prompt = async {
                let lease = registry
                    .renew_control("a", &lease.token, lease.fence)
                    .await?;
                registry
                    .release_control("a", &lease.token, lease.fence)
                    .await
            };
            tokio::time::timeout(Duration::from_secs(1), prompt)
                .await
                .expect("renewal and release queued behind a screenshot")
                .unwrap();
            drop(shutter);
            // Control ended meanwhile: the picture authorizes nothing.
            let look = look.await.unwrap();
            assert_eq!(look.is_none(), stream);
            let lease = registry.acquire_control("a", true).await.unwrap();
            if let Some(frame) = look {
                assert_eq!(frame.screenshot.width, 100);
                assert!(registry
                    .control_input("a", &lease.token, lease.fence, &frame.frame_id, None, CLICK)
                    .await
                    .is_err());
            }
            assert!(guest.sent().is_empty());
            assert_eq!(guest.shots(), 3);
        }
    }
    /// A middle or triple click is several messages. A person who takes over
    /// between them must neither leave a button down nor make it look as if
    /// nothing had been clicked, because then it would be clicked again.
    #[tokio::test]
    async fn a_click_that_had_begun_is_never_called_unsent() {
        for (button, count, takeover_at, sent) in [
            (MouseButton::Middle, 1, "mouse_down", 1),
            (MouseButton::Left, 3, "mouse_down", 1),
            (MouseButton::Left, 3, "mouse_up", 1),
            (MouseButton::Middle, 1, "move_cursor", 0),
        ] {
            let mut desktop = RemoteDesktop::default();
            let commands = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (log, preempt) = (commands.clone(), desktop.preempt.clone());
            let raw = CuaRemoteClient::from_handler(Arc::new(move |request, _| {
                if request.command == takeover_at {
                    preempt.epoch.fetch_add(1, Ordering::SeqCst);
                }
                log.lock().unwrap().push(request.command);
                Box::pin(async { Ok(json!({})) })
            }));
            let client = desktop.agent_client(&raw);
            let action = UiAction::Click {
                button: Some(button),
                count: Some(count),
            };
            let error = desktop
                .run_mutation(deliver(&client, Some(Point { x: 1, y: 1 }), &action))
                .await
                .unwrap_err();
            let commands = commands.lock().unwrap();
            for command in ["mouse_down", "mouse_up"] {
                assert_eq!(
                    commands.iter().filter(|sent| *sent == command).count(),
                    sent
                );
            }
            assert_eq!(was_not_sent(&error), sent == 0, "{takeover_at}: {error}");
            // The button is up, so the person can go on.
            desktop.require_quiescent().unwrap();
        }
    }
    #[tokio::test]
    async fn lume_unsupported_compounds_do_not_move_or_quarantine_the_desktop() {
        let raw = CuaRemoteClient::from_checked_handler(
            Arc::new(|_, _| Box::pin(async { panic!("no request may be submitted") })),
            Some(crate::cua_sandbox::lume::driver::preflight),
        );
        let mut desktop = RemoteDesktop::default();
        let client = desktop.agent_client(&raw);
        let point = Some(Point { x: 1, y: 1 });
        for action in [
            UiAction::Click {
                button: Some(MouseButton::Middle),
                count: None,
            },
            UiAction::Click {
                button: None,
                count: Some(3),
            },
            UiAction::Scroll {
                opts: crate::automation::types::ScrollOpts { dx: 1, dy: -1 },
            },
        ] {
            let result = async {
                preflight(&client, &action)?;
                desktop.run_mutation(deliver(&client, point, &action)).await
            }
            .await;
            assert!(matches!(result, Err(AutomationError::UnsupportedPlatform)));
            desktop.require_quiescent().unwrap();
        }
        preflight(
            &client,
            &UiAction::Click {
                button: None,
                count: Some(2),
            },
        )
        .unwrap();
    }

    #[test]
    fn remote_desktop_refuses_native_focus_before_input_dispatch() {
        for point in [None, Some(Point { x: 20, y: 20 })] {
            assert!(matches!(
                validate_action(point, &UiAction::Focus),
                Err(AutomationError::UnsupportedPlatform)
            ));
        }
    }
    #[test]
    fn retained_lume_work_allows_agent_continuation_but_requires_stop_before_human_control() {
        let mut desktop = RemoteDesktop { retained_execution_group: true, ..Default::default() };
        assert!(desktop.require_agent().is_ok());
        assert!(desktop.acquire().is_err());
        desktop.confirm_quiescence();
        assert!(desktop.acquire().is_ok());
    }
    #[tokio::test]
    async fn upload_admission_must_revalidate_a_lease_that_expires_before_dispatch() {
        let mut desktop = RemoteDesktop::default();
        let lease = desktop.acquire().unwrap();
        desktop.require_controller(&lease.token).unwrap();
        // Model a Docker admission await taking longer than the remaining lease.
        desktop.control.lease.as_mut().unwrap().deadline =
            Instant::now() - Duration::from_millis(1);
        tokio::task::yield_now().await;
        let mut dispatched = false;
        let result: Result<()> = async {
            desktop.require_controller(&lease.token)?;
            desktop
                .run_mutation(async {
                    dispatched = true;
                    Ok(())
                })
                .await
        }
        .await;
        assert!(result.is_err());
        assert!(!dispatched);
        assert!(desktop.require_agent().is_ok());
    }

    #[tokio::test]
    async fn acknowledged_file_error_preserves_control_but_cancelled_upload_quarantines() {
        let mut desktop = RemoteDesktop::default();
        let lease = desktop.acquire().unwrap();
        let reply = desktop
            .run_mutation(async {
                Ok(super::super::file_transfer::TransferReply(Err(
                    "File exists".into(),
                )))
            })
            .await
            .unwrap();
        assert!(reply.upload("/file", 0, "hash").is_err());
        assert!(desktop.require_controller(&lease.token).is_ok());
        let operation = desktop.run_mutation(std::future::pending::<
            Result<super::super::file_transfer::TransferReply>,
        >());
        assert!(tokio::time::timeout(Duration::from_millis(1), operation)
            .await
            .is_err());
        assert!(desktop.require_controller(&lease.token).is_err());
        desktop.invalidate();
        assert!(desktop.require_agent().is_err());
        desktop.confirm_quiescence();
        assert!(desktop.require_agent().is_ok());
    }

    #[test]
    fn two_local_viewers_polling_at_one_hertz_stay_under_the_frame_cap() {
        let mut desktop = RemoteDesktop::for_target("c1".into(), Default::default());
        // Five live proofs per viewer in the five-second window, two viewers.
        for _ in 0..10 {
            let shown = Arc::new(FrameSketch::new(1, 1, 3, &[0; 3]));
            let since = desktop.control.revision();
            desktop
                .control
                .register_frame(LOCAL_PRINCIPAL, 1000, i64::MAX, shown, since)
                .unwrap();
        }
        let lease = desktop.acquire().unwrap();
        assert!(desktop.require_controller(&lease.token).is_ok());
    }

    #[test]
    fn desktop_identity_is_bound_to_connection_and_never_resolves_local_apps() {
        let locator = AppLocator::BundleId {
            bundle_id: desktop_application("a").bundle_id.unwrap(),
        };
        assert!(require_desktop_locator("a", &locator).is_ok());
        assert!(require_desktop_locator("b", &locator).is_err());
        assert!(require_desktop_locator(
            "a",
            &AppLocator::DisplayName {
                display_name: "Safari".into()
            }
        )
        .is_err());
    }
    #[test]
    fn takeover_excludes_agents_other_controllers_and_expired_tokens() {
        let mut desktop = RemoteDesktop::default();
        let lease = desktop.acquire().unwrap();
        assert!(desktop.require_agent().is_err());
        assert!(desktop.acquire().is_err());
        assert!(desktop.require_controller("wrong").is_err());
        assert!(desktop.require_controller(&lease.token).is_ok());
        desktop.control.lease.as_mut().unwrap().deadline =
            Instant::now() - Duration::from_millis(1);
        assert!(desktop.require_controller(&lease.token).is_err());
        assert!(desktop.require_agent().is_ok());
        assert_ne!(desktop.acquire().unwrap().token, lease.token);
    }
    #[test]
    fn requested_tree_depth_is_enforced_before_session_projection() {
        let mut roots = crate::automation::cua_route::flatten_a11y(
            &json!({"children":[{"children":[{"title":"hidden"}]}]}),
            0,
        );
        assert!(limit_tree_depth(&mut roots, 1));
        assert!(!limit_tree_depth(&mut roots, 1));
        assert!(roots[0].children.as_ref().unwrap()[0].children.is_none());
    }
    #[test]
    fn manual_input_rejects_out_of_surface_coordinates() {
        assert!(validate_point(Point { x: 99, y: 49 }, 100, 50).is_ok());
        assert!(validate_point(Point { x: 100, y: 49 }, 100, 50).is_err());
        assert!(validate_point(Point { x: -1, y: 0 }, 100, 50).is_err());
    }
    async fn fixture() -> (
        CuaSandboxRegistry,
        tokio::task::JoinHandle<()>,
        std::sync::Arc<tokio::sync::Mutex<Vec<String>>>,
    ) {
        fixture_with_input_gate(None).await
    }

    async fn fixture_with_input_gate(
        input_gate: Option<std::sync::Arc<tokio::sync::Notify>>,
    ) -> (
        CuaSandboxRegistry,
        tokio::task::JoinHandle<()>,
        std::sync::Arc<tokio::sync::Mutex<Vec<String>>>,
    ) {
        fixture_with_frame(input_gate, None).await
    }

    async fn fixture_with_frame(
        input_gate: Option<std::sync::Arc<tokio::sync::Notify>>,
        frame: Option<Vec<u8>>,
    ) -> (
        CuaSandboxRegistry,
        tokio::task::JoinHandle<()>,
        std::sync::Arc<tokio::sync::Mutex<Vec<String>>>,
    ) {
        use futures_util::{SinkExt, StreamExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let calls = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let server = tokio::spawn(async move {
            let mut ws = super::super::remote_client::accept_test_client(&listener).await;
            let image = xcap::image::RgbaImage::new(100, 80);
            let mut png = std::io::Cursor::new(Vec::new());
            image
                .write_to(&mut png, xcap::image::ImageFormat::Png)
                .unwrap();
            let bytes = base64::engine::general_purpose::STANDARD
                .encode(frame.unwrap_or_else(|| png.into_inner()));
            while let Some(Ok(message)) = ws.next().await {
                let Ok(text) = message.to_text() else {
                    continue;
                };
                let request: serde_json::Value = serde_json::from_str(text).unwrap();
                let command = request["command"].as_str().unwrap();
                recorded.lock().await.push(command.to_owned());
                if command == "left_click" {
                    if let Some(gate) = &input_gate {
                        gate.notified().await;
                    }
                }
                let response = match command {
                    "screenshot" => json!({"image_data":bytes}),
                    "get_accessibility_tree" => {
                        json!({"tree":{"role":"desktop","title":"Desktop"}})
                    }
                    _ => json!({"success":true}),
                };
                if ws
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        response.to_string().into(),
                    ))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        let client = CuaRemoteClient::connect(
            "127.0.0.1",
            port,
            super::super::remote_client::TEST_AUTH_TOKEN,
        )
        .await
        .unwrap();
        let registry = CuaSandboxRegistry::default();
        registry.insert_test_client("a", client).await;
        (registry, server, calls)
    }

    fn png_frame() -> Vec<u8> {
        let mut png = std::io::Cursor::new(Vec::new());
        xcap::image::RgbaImage::new(100, 80)
            .write_to(&mut png, xcap::image::ImageFormat::Png)
            .unwrap();
        png.into_inner()
    }

    async fn assert_frame_rejected(frame: Vec<u8>, expected_error: &str) {
        let (registry, server, _) = fixture_with_frame(None, Some(frame)).await;
        let result = registry
            .remote_get_app_state(
                "a",
                "invalid-frame".into(),
                "turn".into(),
                AppLocator::BundleId {
                    bundle_id: desktop_application("a").bundle_id.unwrap(),
                },
                GetAppStateOptions::default(),
                ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 100,
                    max_height: 80,
                },
            )
            .await;
        server.abort();
        assert!(result.is_err(), "invalid frame issued an observation token");
        assert!(result.unwrap_err().to_string().contains(expected_error));
        // Invalid read-only observations must not quarantine desktop mutations.
        assert!(registry.desktop_guard("a").await.require_agent().is_ok());
    }

    #[tokio::test]
    async fn screenshot_rejects_truncated_png_with_valid_dimensions() {
        let mut frame = png_frame();
        let idat = frame.windows(4).position(|chunk| chunk == b"IDAT").unwrap();
        frame.truncate(idat + 4);
        assert_eq!(
            xcap::image::ImageReader::new(std::io::Cursor::new(&frame))
                .with_guessed_format()
                .unwrap()
                .into_dimensions()
                .unwrap(),
            (100, 80)
        );
        assert_frame_rejected(frame, "invalid cua screenshot pixels").await;
    }

    #[tokio::test]
    async fn screenshot_rejects_pixel_budget_before_decoding_payload() {
        let mut frame = png_frame();
        frame[16..20].copy_from_slice(&8192_u32.to_be_bytes());
        frame[20..24].copy_from_slice(&8192_u32.to_be_bytes());
        // Repair the IHDR CRC so this is valid metadata, not a corrupt header.
        let mut crc = u32::MAX;
        for byte in &frame[12..29] {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb88320 & (0_u32.wrapping_sub(crc & 1)));
            }
        }
        frame[29..33].copy_from_slice(&(!crc).to_be_bytes());
        assert_eq!(
            xcap::image::ImageReader::new(std::io::Cursor::new(&frame))
                .with_guessed_format()
                .unwrap()
                .into_dimensions()
                .unwrap(),
            (8192, 8192)
        );
        assert_frame_rejected(frame, "cua screenshot exceeds 64 MiB decoded pixel budget").await;
    }

    async fn observe(reg: &CuaSandboxRegistry) -> UiStateRevision {
        look(reg, "a").await.unwrap()
    }

    #[tokio::test]
    async fn remote_tokens_are_target_bound_single_use_and_invalidated_by_takeover() {
        let (registry, server, calls) = fixture().await;
        let revision = observe(&registry).await;
        assert_eq!(revision.surface.pixel_width, 100);
        assert_eq!(revision.surface.pixel_height, 80);
        assert_eq!(revision.app.process_id, 0);
        let request = pixel_action(&revision);
        assert!(registry
            .remote_perform_action("b", request.clone(), "turn")
            .await
            .is_err());
        assert!(registry
            .remote_perform_action("a", request.clone(), "wrong-turn")
            .await
            .is_err());
        let result = registry
            .remote_perform_action("a", request.clone(), "turn")
            .await
            .unwrap();
        assert_eq!(result.status, ActionStatus::Unknown);
        let delivery = result.delivery.as_ref().unwrap();
        assert_eq!(
            delivery.engine,
            crate::automation::session::DeliveryEngine::Remote
        );
        assert_eq!(
            delivery.disposition,
            crate::automation::session::DeliveryDisposition::Unverified
        );
        assert!(!delivery.replay_allowed);
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .filter(|c| *c == "left_click")
                .count(),
            1
        );
        assert!(registry
            .remote_perform_action("a", request, "turn")
            .await
            .is_err());
        let revision = observe(&registry).await;
        let lease = registry.acquire_control("a", true).await.unwrap();
        assert!(registry
            .remote_perform_action("a", pixel_action(&revision), "turn")
            .await
            .is_err());
        assert!(registry.agent_guard("a").await.is_err());
        assert!(registry
            .control_input(
                "a",
                &lease.token,
                lease.fence,
                &registry.desktop_frame("a").await.unwrap().frame_id,
                Some(Point { x: 10, y: 10 }),
                UiAction::Click {
                    button: None,
                    count: Some(0)
                }
            )
            .await
            .is_err());
        assert!(registry
            .renew_control("a", &lease.token, lease.fence)
            .await
            .is_ok());

        let blocked_exec = registry
            .exec(
                "a",
                &["xdotool".into(), "click".into(), "1".into()],
                None,
                &std::collections::BTreeMap::new(),
                None,
                Duration::from_secs(1),
            )
            .await;
        assert!(matches!(
            blocked_exec,
            Err(AutomationError::PermissionDenied { .. })
        ));

        assert!(registry.desktop_frame("a").await.is_ok());
        assert!(registry
            .control_input(
                "a",
                "wrong",
                lease.fence,
                "wrong-frame",
                None,
                UiAction::TypeText {
                    text: "blocked".into()
                }
            )
            .await
            .is_err());
        registry
            .control_input(
                "a",
                &lease.token,
                lease.fence,
                &registry.desktop_frame("a").await.unwrap().frame_id,
                None,
                UiAction::TypeText {
                    text: "hello".into(),
                },
            )
            .await
            .unwrap();
        registry
            .release_control("a", &lease.token, lease.fence)
            .await
            .unwrap();
        assert!(registry
            .remote_perform_action("a", pixel_action(&revision), "turn")
            .await
            .is_err());
        registry.disconnect_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn query_zoom_and_expansion_never_read_another_targets_session() {
        let (registry, server, _) = fixture().await;
        let revision = observe(&registry).await;
        assert!(registry
            .remote_query_elements(
                "b",
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                &Locator::default(),
                10
            )
            .await
            .is_err());
        assert!(registry
            .remote_zoom(
                "b",
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 0,
                    y: 0,
                    width: 10,
                    height: 10
                }
            )
            .await
            .is_err());
        assert!(registry
            .remote_expand("b", &revision.tree.nodes[0].handle, None, 10)
            .await
            .is_err());
        let zoom = registry
            .remote_zoom(
                "a",
                &revision.session_id,
                &revision.lineage_id,
                revision.revision,
                Rect {
                    x: 0,
                    y: 0,
                    width: 10,
                    height: 10,
                },
            )
            .await
            .unwrap();
        assert_eq!(zoom.screenshot.width, 10);
        registry.disconnect_all().await;
        server.abort();
    }
    fn clean_outcome() -> super::super::lifecycle::ExecOutcome {
        super::super::lifecycle::ExecOutcome {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            timed_out: false,
            duration_ms: 0,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    #[tokio::test]
    async fn cancelled_execution_quarantines_connection_until_confirmed_quiescence() {
        let registry = CuaSandboxRegistry::default();
        let executing = registry.clone();
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut desktop = executing.agent_guard("cancelled").await.unwrap();
            desktop
                .run_mutation(async {
                    started.send(()).unwrap();
                    std::future::pending::<Result<super::super::lifecycle::ExecOutcome>>().await
                })
                .await
        });
        started_rx.await.unwrap();
        task.abort();
        let _ = task.await;
        // These must refuse before trying to locate Docker or a desktop server.
        assert!(matches!(
            registry.acquire_control("cancelled", true).await,
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert!(registry.agent_guard("cancelled").await.is_err());
        let mut desktop = registry.desktop_guard("cancelled").await;
        desktop.invalidate(); // Suspend/failure invalidation cannot erase quarantine.
        assert!(desktop.require_agent().is_err());
        desktop.confirm_quiescence(); // Only acknowledged cleanup or stopped/absent container.
        assert!(desktop.require_agent().is_ok());
        assert!(desktop.acquire().is_ok());
    }

    #[tokio::test]
    async fn execution_errors_remain_quarantined_and_acknowledged_cleanup_reopens_admission() {
        let mut desktop = RemoteDesktop::default();
        desktop
            .run_mutation(async { Ok(clean_outcome()) })
            .await
            .unwrap();
        assert!(desktop.require_agent().is_ok());
        assert!(desktop
            .run_mutation(async { Err::<(), _>(backend("transport ended without cleanup frame")) })
            .await
            .is_err());
        assert!(desktop.require_agent().is_err());
        desktop.invalidate();
        assert!(desktop.require_agent().is_err());
    }

    #[tokio::test]
    async fn cancelling_sent_input_invalidates_other_sessions_before_acknowledgement() {
        let gate = std::sync::Arc::new(tokio::sync::Notify::new());
        let (registry, server, calls) = fixture_with_input_gate(Some(gate.clone())).await;
        let first = observe(&registry).await;
        let second = registry
            .remote_get_app_state(
                "a",
                "other-session".into(),
                "turn".into(),
                AppLocator::BundleId {
                    bundle_id: desktop_application("a").bundle_id.unwrap(),
                },
                GetAppStateOptions::default(),
                ScreenshotScalingSettings {
                    enabled: false,
                    max_width: 100,
                    max_height: 80,
                },
            )
            .await
            .unwrap();
        let executing = registry.clone();
        let task = tokio::spawn(async move {
            executing
                .remote_perform_action("a", pixel_action(&first), "turn")
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if calls.lock().await.iter().any(|call| call == "left_click") {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        let _ = task.await;
        gate.notify_one();
        assert!(matches!(
            registry.acquire_control("a", true).await,
            Err(AutomationError::PermissionDenied { .. })
        ));
        // Even after cleanup is independently confirmed, the observation
        // predating the cancelled input must never become valid again.
        registry.desktop_guard("a").await.confirm_quiescence();
        assert!(matches!(
            registry
                .remote_perform_action("a", pixel_action(&second), "turn")
                .await,
            Err(AutomationError::PermissionDenied { .. })
        ));
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .filter(|call| *call == "left_click")
                .count(),
            1
        );
        registry.disconnect_all().await;
        server.abort();
    }
    #[tokio::test]
    async fn takeover_releases_acknowledged_agent_mouse_buttons_before_granting_control() {
        let (registry, server, calls) = fixture().await;
        registry.desktop_guard("a").await.held_mouse_buttons =
            vec![MouseButton::Left, MouseButton::Middle];
        let lease = registry.acquire_control("a", true).await.unwrap();
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .filter(|call| *call == "mouse_up")
                .count(),
            2
        );
        assert!(registry
            .desktop_guard("a")
            .await
            .held_mouse_buttons
            .is_empty());
        registry
            .release_control("a", &lease.token, lease.fence)
            .await
            .unwrap();
        registry.disconnect_all().await;
        server.abort();
    }

    fn controller_session(api: &crate::cua_sandbox::stream::testing::FakeSelkies) {
        api.sessions
            .lock()
            .unwrap()
            .push(crate::cua_sandbox::stream::SelkiesSession {
                id: "s1".into(),
                role: "controller".into(),
            });
    }

    #[tokio::test]
    async fn releasing_control_revokes_the_stream_controller_first() {
        use crate::cua_sandbox::stream::{testing::FakeSelkies, StreamRole};
        let api = std::sync::Arc::new(FakeSelkies::default());
        let (registry, server, _) = fixture().await;
        let registry = registry.with_fake_stream("a", api.clone()).await;
        let viewer = registry.stream_open("a").await.unwrap();
        // Control of the stream needs the lease.
        assert!(registry
            .stream_claim("a", &viewer.viewer_id, "wrong", 0)
            .await
            .is_err());
        let lease = registry.acquire_control("a", true).await.unwrap();
        let grant = registry
            .stream_claim("a", &viewer.viewer_id, &lease.token, lease.fence)
            .await
            .unwrap();
        assert_eq!(grant.role, StreamRole::Controller);
        controller_session(&api);
        registry
            .release_control("a", &lease.token, lease.fence)
            .await
            .unwrap();
        let tables = api.tables.lock().unwrap().clone();
        assert!(tables
            .last()
            .unwrap()
            .as_object()
            .unwrap()
            .values()
            .all(|grant| grant["role"] != "controller"));
        assert!(api.sessions.lock().unwrap().is_empty());
        // The lease is gone only after the revoke: the agent may act again.
        assert!(registry.agent_guard("a").await.is_ok());
        registry.disconnect_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn an_unconfirmed_revoke_keeps_the_lease_and_the_agent_out() {
        use crate::cua_sandbox::stream::testing::FakeSelkies;
        let api = std::sync::Arc::new(FakeSelkies {
            refuse_disconnect_effect: true,
            ..FakeSelkies::default()
        });
        let (registry, server, _) = fixture().await;
        let registry = registry.with_fake_stream("a", api.clone()).await;
        let viewer = registry.stream_open("a").await.unwrap();
        let lease = registry.acquire_control("a", true).await.unwrap();
        registry
            .stream_claim("a", &viewer.viewer_id, &lease.token, lease.fence)
            .await
            .unwrap();
        controller_session(&api);
        *api.lingering.lock().unwrap() = usize::MAX;
        assert!(registry
            .release_control("a", &lease.token, lease.fence)
            .await
            .is_err());
        // Still the human's: renewing works and the agent is refused.
        registry
            .renew_control("a", &lease.token, lease.fence)
            .await
            .unwrap();
        assert!(registry.agent_guard("a").await.is_err());
        // Even with the lease gone (expired), the agent waits for the revoke.
        registry.desktop_guard("a").await.invalidate();
        assert!(registry.agent_guard("a").await.is_err());
        api.sessions.lock().unwrap().clear();
        *api.lingering.lock().unwrap() = 0;
        assert!(registry.agent_guard("a").await.is_ok());
        registry.disconnect_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn a_controller_left_by_an_expired_lease_is_revoked_before_the_agent_runs() {
        use crate::cua_sandbox::stream::testing::FakeSelkies;
        let api = std::sync::Arc::new(FakeSelkies::default());
        let (registry, server, _) = fixture().await;
        let registry = registry.with_fake_stream("a", api.clone()).await;
        let viewer = registry.stream_open("a").await.unwrap();
        let lease = registry.acquire_control("a", true).await.unwrap();
        registry
            .stream_claim("a", &viewer.viewer_id, &lease.token, lease.fence)
            .await
            .unwrap();
        registry.desktop_guard("a").await.invalidate();
        let before = api.tables.lock().unwrap().len();
        assert!(registry.agent_guard("a").await.is_ok());
        let tables = api.tables.lock().unwrap().clone();
        assert_eq!(tables.len(), before + 1);
        assert!(tables.last().unwrap().as_object().unwrap().is_empty());
        registry.disconnect_all().await;
        server.abort();
    }
    #[tokio::test]
    async fn a_docker_stream_capture_yields_to_input_holding_the_desktop() {
        let (registry, server, _calls) = fixture().await;
        let held = registry.desktop_guard("a").await;
        let result = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            registry.desktop_stream_frame("a"),
        )
        .await
        .expect("a stream capture must not wait behind input");
        assert!(result.unwrap().is_none());
        drop(held);
        let (frame, _, image) = registry.desktop_stream_frame("a").await.unwrap().unwrap();
        assert_eq!(image.width(), frame.screenshot.width);
        // The RPC frame path still waits its turn instead of skipping.
        registry.desktop_frame("a").await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn rpc_control_refreshes_idle_loopback_proofs_without_reusing_them() {
        use super::super::{frame_source::CuaNativeFrameProvider, wake_desktop_frames};
        use cognia_remote_desktop::{
            commands::{install, installed, RemoteDesktopState},
            frames::{FrameHeader, IDENTICAL_BACKOFF, JPEG, UNCHANGED},
            session::{Principal, SessionMode},
        };
        use futures_util::StreamExt;
        let (registry, server, calls) = fixture().await;
        let dir = tempfile::tempdir().unwrap();
        install(RemoteDesktopState::open(dir.path()));
        let state = installed().unwrap();
        let host = state.host().unwrap();
        let provider = CuaNativeFrameProvider::new(registry.clone(), Arc::new(|p, _| p.is_local()));
        host.register_native_frames("sandbox", Arc::new(provider))
            .unwrap();
        let session = host
            .open_session(
                &Principal::local(),
                "sandbox:a",
                "native",
                SessionMode::View,
                false,
            )
            .await
            .unwrap();
        let (mut viewer, _) = tokio_tungstenite::connect_async(session.url.unwrap())
            .await
            .unwrap();
        let first = viewer.next().await.unwrap().unwrap().into_data();
        assert_eq!(FrameHeader::decode(&first).unwrap().encoding, JPEG);
        // Wait for the real poller to back off while the pixels stay static.
        tokio::time::timeout(Duration::from_secs(6), async {
            while calls.lock().await.len() <= IDENTICAL_BACKOFF as usize {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let lease = registry.acquire_control("a", true).await.unwrap();
        wake_desktop_frames("sandbox:a");
        let mut ids = std::collections::BTreeSet::new();
        for key in ["a", "b", "c", "d"] {
            let bytes = tokio::time::timeout(Duration::from_secs(1), viewer.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_data();
            let frame = FrameHeader::decode(&bytes).unwrap();
            assert_eq!(frame.encoding, UNCHANGED);
            assert_eq!(frame.fence, lease.fence);
            assert!(ids.insert(frame.frame_id));
            let id = frame.frame_id.to_string();
            let send = || {
                registry.control_input(
                    "a",
                    &lease.token,
                    lease.fence,
                    &id,
                    None,
                    UiAction::TypeText { text: key.into() },
                )
            };
            send().await.unwrap();
            wake_desktop_frames("sandbox:a");
            assert!(send().await.is_err());
        }
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .filter(|c| *c == "type_text")
                .count(),
            4
        );
        registry
            .release_control("a", &lease.token, lease.fence)
            .await
            .unwrap();
        install(RemoteDesktopState::unavailable());
        server.abort();
    }

    #[tokio::test]
    async fn native_stream_frame_keeps_the_existing_input_proof_and_human_lease() {
        use cognia_remote_desktop::frames::NativeFrameProvider;
        let (registry, server, calls) = fixture().await;
        let lease = registry.acquire_control("a", true).await.unwrap();
        let before = calls
            .lock()
            .await
            .iter()
            .filter(|call| call.as_str() == "screenshot")
            .count();
        let provider = super::super::frame_source::CuaNativeFrameProvider::new(
            registry.clone(),
            Arc::new(|p, _| p.is_local())
        );
        let source = provider
            .resolve(
                "a".into(),
                cognia_remote_desktop::session::Principal::local()
            )
            .await
            .unwrap();
        let frame = source.capture().await.unwrap();
        assert!(frame.human_controlled);
        assert_eq!(frame.fence, lease.fence);
        assert_eq!(
            calls
                .lock()
                .await
                .iter()
                .filter(|call| call.as_str() == "screenshot")
                .count(),
            before + 1
        );
        let desktop = registry.desktop_guard("a").await;
        assert_eq!(
            desktop.control.status().lease.unwrap().dto.expires_at,
            lease.expires_at
        );
        assert_eq!(
            desktop.control.status().lease.unwrap().dto.token,
            lease.token
        );
        assert!(desktop
            .control
            .frame(LOCAL_PRINCIPAL, &frame.frame_id, frame.fence)
            .is_ok());
        drop(desktop);
        registry
            .control_input(
                "a",
                &lease.token,
                lease.fence,
                &frame.frame_id,
                Some(Point { x: 1, y: 1 }),
                UiAction::Scroll {
                    opts: ScrollOpts { dx: 0, dy: 0 }
                }
            )
            .await
            .unwrap();
        server.abort();
    }
}
