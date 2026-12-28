//! The screens of member desktops (ADR-0276): frames out, input in.
//!
//! A desktop is reached over streams its Host opens, never over a port. Nobody
//! sees one without a grant, and a grant is made only after the Host has
//! checked who asks for which desktop. Everything ends the moment the desktop
//! is hidden, which comes before it is paused or removed.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use cognia_remote_desktop::{
    audit,
    control::{ControlLease, ControlLeaseCore},
    error::{RemoteDesktopError, Result},
    frames::{
        blocking, AdmissionCache, CapturedFrame, FrameFuture, FrameSource, NativeFrameProvider,
        NativeInput, NativeInputError, NativeInputFuture, NativeInputSink, NativeTargetSummary,
        FRAME_PROOFS_PER_PRINCIPAL,
    },
    session::{Principal, SessionMode},
};
use parking_lot::Mutex;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite};

use super::desktop_session::{
    aimed_points, deliver, input_audit_fields, observe, validate_control_action, validate_point,
};
use super::remote_client::CuaRemoteClient;
use super::{frame_source, protocol};
use crate::automation::commands::now_ms;
use crate::automation::session::UiAction;
use crate::automation::types::AutomationError;

pub trait GuestStream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> GuestStream for T {}

/// Opens a new stream to the server of a running desktop, and tells the secret
/// that server expects.
#[async_trait]
pub trait GuestPort: Send + Sync {
    async fn connect(
        &self,
        desktop: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), String>;
}

/// Frames are shared by everyone who watches a desktop, so their proofs cannot
/// belong to one device. The control lease has its own secret.
const VIEWERS: &str = "member";
/// What a failed input may have left pressed.
const HELD_KEYS: [&str; 4] = ["ctrl", "alt", "shift", "super"];

struct Grant {
    mode: SessionMode,
    expires: Instant,
}

struct State {
    client: Option<Arc<CuaRemoteClient>>,
    control: ControlLeaseCore,
    /// The last input may have arrived in part.
    unsettled: bool,
}

struct Screen {
    id: String,
    live: Arc<AtomicBool>,
    last_used_ms: AtomicI64,
    grants: Mutex<HashMap<String, Grant>>,
    state: tokio::sync::Mutex<State>,
}

impl Screen {
    fn granted(&self, principal: &str, mode: SessionMode) -> bool {
        self.live.load(Ordering::SeqCst)
            && self.grants.lock().get(principal).is_some_and(|grant| {
                Instant::now() < grant.expires
                    && (mode == SessionMode::View || grant.mode == SessionMode::Control)
            })
    }

    async fn admit(&self, principal: &Principal, mode: SessionMode) -> Result<()> {
        let forbidden = || RemoteDesktopError::new("remote_desktop_forbidden");
        if !self.granted(principal.id(), mode) {
            return Err(forbidden());
        }
        // The device's own standing is read from the pairing store.
        let device = principal.clone();
        blocking(move || device.admitted(mode).then_some(()).ok_or_else(forbidden)).await
    }

    fn audit(&self, principal: &Principal, kind: &str, allowed: bool, fields: serde_json::Value) {
        let decision = if allowed { "allowed" } else { "refused" };
        audit::record_background(
            kind,
            "managed-desktop",
            &self.id,
            principal.id(),
            decision,
            0,
            fields,
        );
    }
}

struct Inner {
    guests: Arc<dyn GuestPort>,
    screens: Mutex<HashMap<String, Arc<Screen>>>,
}

#[derive(Clone)]
pub struct MemberScreens(Arc<Inner>);

impl MemberScreens {
    pub fn new(guests: Arc<dyn GuestPort>) -> Self {
        Self(Arc::new(Inner {
            guests,
            screens: Mutex::default(),
        }))
    }

    /// Let a running desktop be watched. Showing it again changes nothing.
    pub fn show(&self, desktop: &str) {
        let mut screens = self.0.screens.lock();
        screens.entry(desktop.to_string()).or_insert_with(|| {
            Arc::new(Screen {
                id: desktop.to_string(),
                live: Arc::new(AtomicBool::new(true)),
                last_used_ms: AtomicI64::new(now_ms()),
                grants: Mutex::default(),
                state: tokio::sync::Mutex::new(State {
                    client: None,
                    control: ControlLeaseCore::with_frame_limit(FRAME_PROOFS_PER_PRINCIPAL),
                    unsettled: false,
                }),
            })
        });
    }

    /// End every session of a desktop at once, also input that is on its way.
    pub fn hide(&self, desktop: &str) {
        if let Some(screen) = self.0.screens.lock().remove(desktop) {
            screen.live.store(false, Ordering::SeqCst);
        }
    }

    /// When the member last did something here. `None` while it is hidden.
    pub fn last_used_ms(&self, desktop: &str) -> Option<i64> {
        let screens = self.0.screens.lock();
        screens
            .get(desktop)
            .map(|screen| screen.last_used_ms.load(Ordering::SeqCst))
    }

    /// Admit `principal` to a desktop the Host has checked is theirs. The
    /// answer turns false when the desktop is hidden.
    pub fn grant(
        &self,
        desktop: &str,
        principal: &str,
        mode: SessionMode,
        expires: Instant,
    ) -> Option<Arc<AtomicBool>> {
        let screen = self.find(desktop).ok()?;
        let mut grants = screen.grants.lock();
        let now = Instant::now();
        grants.retain(|_, grant| now < grant.expires);
        // Looking on in a second window does not take control from the first.
        let kept = grants.remove(principal);
        let (mode, expires) = match kept {
            Some(kept) if kept.mode == SessionMode::Control && mode == SessionMode::View => {
                (kept.mode, kept.expires.max(expires))
            }
            _ => (mode, expires),
        };
        grants.insert(principal.to_string(), Grant { mode, expires });
        drop(grants);
        screen.last_used_ms.store(now_ms(), Ordering::SeqCst);
        Some(screen.live.clone())
    }

    fn find(&self, desktop: &str) -> Result<Arc<Screen>> {
        let screens = self.0.screens.lock();
        screens
            .get(desktop)
            .cloned()
            .ok_or_else(|| RemoteDesktopError::new("remote_desktop_native_unavailable"))
    }

    async fn client(&self, desktop: &str, state: &mut State) -> Result<Arc<CuaRemoteClient>> {
        if let Some(client) = state.client.as_ref().filter(|client| !client.is_closed()) {
            return Ok(client.clone());
        }
        let connect = async {
            let failed = |message: String| AutomationError::BackendError { message };
            let (first, token) = self.0.guests.connect(desktop).await.map_err(failed)?;
            let first = Mutex::new(Some(first));
            let open = || {
                let ready = first.lock().take();
                async move {
                    match ready {
                        Some(stream) => Ok(stream),
                        None => {
                            let again = self.0.guests.connect(desktop).await;
                            again.map(|(stream, _)| stream).map_err(failed)
                        }
                    }
                }
            };
            CuaRemoteClient::connect_over(open, &token).await
        };
        let client = connect.await.map_err(|error| {
            log::warn!("member desktop {desktop} cannot be reached: {error}");
            RemoteDesktopError::new("remote_desktop_native_unavailable")
        })?;
        state.client = Some(client.clone());
        Ok(client)
    }
}

fn busy() -> RemoteDesktopError {
    RemoteDesktopError::new("remote_desktop_native_busy")
}

fn unavailable(_: impl std::fmt::Display) -> RemoteDesktopError {
    RemoteDesktopError::new("remote_desktop_native_unavailable")
}

impl NativeFrameProvider for MemberScreens {
    /// The organization's ledger lists a member's desktops, not this.
    fn list(&self, _: Principal) -> FrameFuture<Vec<NativeTargetSummary>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn resolve(&self, id: String, principal: Principal) -> FrameFuture<Arc<dyn FrameSource>> {
        let screens = self.clone();
        Box::pin(async move {
            let screen = screens.find(&id)?;
            screen.admit(&principal, SessionMode::View).await?;
            Ok(Arc::new(Source(Arc::new(Viewer {
                screens,
                screen,
                principal,
                verified: AdmissionCache::default(),
            }))) as Arc<dyn FrameSource>)
        })
    }

    fn acquire_input(
        &self,
        id: String,
        principal: Principal,
        _takeover: bool,
    ) -> FrameFuture<Arc<dyn NativeInputSink>> {
        let screens = self.clone();
        Box::pin(async move {
            let screen = screens.find(&id)?;
            screen.admit(&principal, SessionMode::Control).await?;
            let mut state = screen.state.lock().await;
            state.control.expire();
            if state.control.lease.is_some() {
                return Err(RemoteDesktopError::new("remote_desktop_control_busy"));
            }
            screens.client(&id, &mut state).await?;
            let lease = state.control.issue(VIEWERS, now_ms(), i64::MAX);
            drop(state);
            screen.audit(&principal, "remote_desktop.lease.acquire", true, json!({}));
            Ok(Arc::new(Hand {
                viewer: Arc::new(Viewer {
                    screens,
                    screen,
                    principal,
                    verified: AdmissionCache::default(),
                }),
                lease,
            }) as Arc<dyn NativeInputSink>)
        })
    }
}

struct Viewer {
    screens: MemberScreens,
    screen: Arc<Screen>,
    principal: Principal,
    verified: AdmissionCache,
}

impl Viewer {
    /// The grant is looked at every time; the pairing store once a second.
    async fn admitted(&self) -> Result<()> {
        if self.verified.fresh() && self.screen.granted(self.principal.id(), SessionMode::View) {
            return Ok(());
        }
        let outcome = self.screen.admit(&self.principal, SessionMode::View).await;
        match outcome {
            Ok(()) => self.verified.mark(),
            Err(_) => self.verified.clear(),
        }
        outcome
    }

    async fn capture(&self) -> Result<CapturedFrame> {
        self.admitted().await?;
        // The screen is not held during the screenshot, so an input, a renewal
        // or a release does not queue behind it.
        let (client, began) = {
            let mut state = self.screen.state.try_lock().map_err(|_| busy())?;
            state.control.expire();
            let client = self.screens.client(&self.screen.id, &mut state).await?;
            (client, state.control.revision())
        };
        let look = observe(&client).await.map_err(unavailable)?;
        let (proof, human) = {
            let mut state = self.screen.state.try_lock().map_err(|_| busy())?;
            state.control.expire();
            let proof = state
                .control
                .register_frame(VIEWERS, now_ms(), i64::MAX, look.shown, began)
                .map_err(|_| busy())?;
            (proof, state.control.status().lease.is_some())
        };
        let (captured_at, pixels) = (look.screenshot.captured_at, look.image);
        self.admitted().await?;
        frame_source::from_pixels(proof.frame_id, proof.fence, captured_at, pixels, human).await
    }
}

struct Source(Arc<Viewer>);

impl FrameSource for Source {
    fn authorize(&self) -> FrameFuture<()> {
        let viewer = self.0.clone();
        Box::pin(async move { viewer.admitted().await })
    }

    fn capture(&self) -> FrameFuture<CapturedFrame> {
        let viewer = self.0.clone();
        Box::pin(async move { viewer.capture().await })
    }
}

#[derive(Clone)]
struct Hand {
    viewer: Arc<Viewer>,
    lease: ControlLease,
}

impl Hand {
    async fn input(&self, input: NativeInput) -> std::result::Result<(), NativeInputError> {
        let invalid = |_| NativeInputError::refused("remote_desktop_input_invalid");
        let expired =
            || NativeInputError::fatal(RemoteDesktopError::new("remote_desktop_control_expired"));
        let stale = || NativeInputError::refused("remote_desktop_input_stale_frame");
        let Viewer {
            screens,
            screen,
            principal,
            ..
        } = &*self.viewer;
        let admission = screen.admit(principal, SessionMode::Control).await;
        admission.map_err(NativeInputError::fatal)?;
        let (frame_id, point, action) =
            frame_source::local_input(input).map_err(|_| invalid(()))?;
        let mut state = screen.state.lock().await;
        let lease = &self.lease;
        let held = state
            .control
            .require_lease(VIEWERS, &lease.token, lease.fence);
        held.map_err(|_| expired())?;
        let frame = state.control.frame(VIEWERS, &frame_id, lease.fence);
        let frame = frame.map_err(|_| stale())?.clone();
        for point in point.iter().chain(match &action {
            UiAction::Drag { to, .. } => Some(to),
            _ => None,
        }) {
            let (width, height) = frame.shown.dimensions();
            validate_point(*point, width, height).map_err(|_| invalid(()))?;
        }
        validate_control_action(point, &action).map_err(|_| invalid(()))?;
        // The stream is the only thing that looks at this screen, so its newest
        // frame says whether the target is still there.
        let aimed = aimed_points(point, &action);
        let newest = state.control.newest_frame(VIEWERS);
        if newest.is_some_and(|newest| {
            let control = &state.control;
            !control.still_aims(VIEWERS, &frame, &newest.shown, &aimed)
        }) {
            return Err(stale());
        }

        let client = screens.client(&screen.id, &mut state).await;
        let client = client.map_err(NativeInputError::fatal)?;
        let taken = state.control.take_frame(VIEWERS, &frame_id, lease.fence);
        taken.map_err(|_| stale())?;
        let deadline = state.control.lease.as_ref().map(|lease| lease.deadline);
        let deadline = deadline.ok_or_else(expired)?.min(frame.deadline);
        let live = screen.live.clone();
        let client = client.fenced(Arc::new(move || {
            Instant::now() < deadline && live.load(Ordering::SeqCst)
        }));
        let work = async {
            if state.unsettled {
                let_go(&client).await?;
            }
            state.unsettled = true;
            deliver(&client, point, &action).await?;
            state.unsettled = false;
            Ok::<_, AutomationError>(())
        };
        let sent = tokio::time::timeout_at(deadline.into(), work).await;
        screen.last_used_ms.store(now_ms(), Ordering::SeqCst);
        let (action_kind, count) = input_audit_fields(&action);
        let done = matches!(sent, Ok(Ok(())));
        screen.audit(
            principal,
            "remote_desktop.input",
            done,
            json!({ "action_kind": action_kind, "count": count }),
        );
        if done {
            return Ok(());
        }
        // A late answer must not be taken for that of a later request.
        state.client = None;
        Err(expired())
    }
}

/// Release whatever an input that broke off may have left pressed. Releasing
/// what is not pressed does nothing.
async fn let_go(client: &CuaRemoteClient) -> crate::automation::types::Result<()> {
    for button in ["left", "middle", "right"] {
        let up = json!({ "button": button });
        client.call_simple("mouse_up", up).await?;
    }
    for key in HELD_KEYS {
        client
            .call(protocol::key_transition_request(key, false))
            .await?;
    }
    Ok(())
}

impl NativeInputSink for Hand {
    fn fence(&self) -> u64 {
        self.lease.fence
    }

    fn input(&self, input: NativeInput) -> NativeInputFuture {
        let hand = self.clone();
        Box::pin(async move { Hand::input(&hand, input).await })
    }

    fn renew(&self) -> FrameFuture<()> {
        let hand = self.clone();
        Box::pin(async move {
            let screen = &hand.viewer.screen;
            screen
                .admit(&hand.viewer.principal, SessionMode::Control)
                .await?;
            let mut state = screen.state.lock().await;
            let lease = &hand.lease;
            state
                .control
                .renew(VIEWERS, &lease.token, lease.fence, now_ms(), i64::MAX)
                .map(|_| ())
                .map_err(|_| RemoteDesktopError::new("remote_desktop_control_expired"))
        })
    }

    fn release(&self) -> FrameFuture<()> {
        let hand = self.clone();
        Box::pin(async move {
            let screen = &hand.viewer.screen;
            let mut state = screen.state.lock().await;
            let lease = &hand.lease;
            // One that ran out has nothing to give back.
            if state
                .control
                .require_lease(VIEWERS, &lease.token, lease.fence)
                .is_ok()
            {
                state.control.invalidate();
                screen.audit(
                    &hand.viewer.principal,
                    "remote_desktop.lease.release",
                    true,
                    json!({}),
                );
            }
            Ok(())
        })
    }
}

#[cfg(test)]
#[path = "member_screen_tests.rs"]
mod tests;
