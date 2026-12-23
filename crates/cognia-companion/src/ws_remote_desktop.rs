//! Companion transports for remote desktop viewers (ADR-0234).
//!
//! A paired device opens a session with `remote_desktop_session_open`; the
//! Host's bridge then waits for that device's viewer stream. This module
//! delivers it from the two ways a device reaches the Host:
//!
//! * **LAN.** `POST /api/auth/socket-ticket { channel: "remote-desktop",
//!   sessionId }` issues a single-use ticket bound to
//!   `/ws/remote-desktop/{sessionId}`; `GET` on that path with the ticket
//!   redeems it, attaches as the ticket's device and upgrades. Binary frames
//!   only, `binary` subprotocol, 1 MiB per frame.
//! * **Relay.** A reliable, ordered `cognia.rfb` datachannel per session on the
//!   live peer. Signaling binds the peer to its device. The first message is
//!   text `{"type":"attach","sessionId":…}`; the Host answers text
//!   `{"type":"attached"}` or `{"type":"error","code":…}` and closes. After
//!   that both directions carry binary RFB bytes, at most
//!   [`DC_CHUNK_BYTES`] per message.
//!
//! Either way the bridge only ever sees an in-memory byte pipe, and the
//! session's owner check, its once-only attach and its live admission all live
//! in `cognia-remote-desktop`. [`device_principal`] is the one place a device
//! is turned into a remote desktop principal, for the commands too.

use std::{collections::HashMap, sync::Arc, time::Duration};
use once_cell::sync::Lazy;
use parking_lot::Mutex;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query,
    },
    http::StatusCode,
    response::Response,
};
use cognia_companion_connectivity::signaling::peer::DataChannelTag;
use cognia_remote_desktop::{
    assistance::AssistanceSessionGuard,
    bridge::{ViewerStream, MAX_FRAME_BYTES},
    commands::installed,
    error::RemoteDesktopError,
    session::{Principal, SessionMode},
};

/// Host-minted binding for exactly one native viewer. The pool owns the
/// revocation fence, including the live generation and owner consent.
pub struct AssistanceBinding {
    pub guard: AssistanceSessionGuard,
    pub tenant: String,
    pub org: String,
    pub viewer: String,
    pub device: String,
    pub mode: SessionMode,
    pub expires: std::time::Instant,
    pub live: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl AssistanceBinding {
    fn check(
        &self,
        viewer: &str,
        device: &str,
        now: std::time::Instant,
    ) -> Result<(), &'static str> {
        let guard = &self.guard;
        if self.viewer != viewer
            || self.device != device
            || viewer.is_empty()
            || self.org.is_empty()
            || self.tenant.is_empty()
            || device.is_empty()
            || guard.allocation_generation == 0
            || guard.owner_user_id.is_empty()
            || guard.desktop_id.is_empty()
        {
            return Err("assistance_recipient_mismatch");
        }
        if now >= self.expires || !(self.live)() || guard.permissions.native_protocol_bypass_allowed
        {
            return Err("assistance_expired_or_revoked");
        }
        if viewer != guard.owner_user_id && !guard.permissions.observe {
            return Err("assistance_observe_not_authorized");
        }
        guard.check_frame_emission(guard.allocation_generation, None)?;
        if self.mode == SessionMode::Control {
            if !guard.holder.as_ref().is_some_and(|h| h.controller_user_id==viewer
                && h.controller_device_id==device && h.control_epoch==guard.control_epoch && h.expires_at > now)
                || (viewer != guard.owner_user_id && (!guard.permissions.input ||
                    guard.projection != cognia_remote_desktop::assistance::ProjectionScope::IsolatedAssistanceGuest)) {
                return Err("assistance_input_not_authorized");
            }
        }
        Ok(())
    }
}

static ASSISTANCE_GUARDS: Lazy<Mutex<HashMap<String, Arc<AssistanceBinding>>>> =
    Lazy::new(Default::default);

pub fn register_assistance_guard(
    session_id: &str,
    binding: AssistanceBinding,
) -> Result<(), &'static str> {
    let now = std::time::Instant::now();
    if !valid_session_id(session_id)
        || binding.expires.saturating_duration_since(now)
            > Duration::from_secs(cognia_core::deployment::Q1_ASSISTANCE_MAX_SECS)
    {
        return Err("assistance_invalid_session");
    }
    binding.check(&binding.viewer, &binding.device, now)?;
    let mut guards = ASSISTANCE_GUARDS.lock();
    guards.retain(|_, entry| entry.expires > now);
    if guards.contains_key(session_id) {
        return Err("assistance_session_already_bound");
    }
    guards.insert(session_id.to_owned(), Arc::new(binding));
    Ok(())
}

pub fn remove_assistance_guard(session_id: &str, device: &str) {
    let mut guards = ASSISTANCE_GUARDS.lock();
    if guards
        .get(session_id)
        .is_some_and(|entry| entry.device == device)
    {
        guards.remove(session_id);
    }
}

/// Signaling allocates its transport before the RFB handshake supplies the
/// session ID. The handshake revalidates that exact ID before sending bytes.
pub(crate) fn has_bound_viewer(tenant: &str, device: &str) -> bool {
    let ids: Vec<_> = ASSISTANCE_GUARDS.lock().iter()
        .filter(|(_, binding)| binding.tenant == tenant && binding.device == device)
        .map(|(id, _)| id.clone()).collect();
    ids.iter().any(|id| validate_assistance_ws_attach(id, Some(tenant), device).is_ok())
}

pub fn validate_assistance_ws_attach(
    session_id: &str,
    tenant_id: Option<&str>,
    device_id: &str,
) -> Result<(), &'static str> {
    if crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::SingleUser {
        return Ok(());
    }
    let binding = ASSISTANCE_GUARDS
        .lock()
        .get(session_id)
        .cloned()
        .ok_or("assistance_guard_required")?;
    let switches = cognia_core::deployment::OrgCapabilitySwitches::from_env();
    use cognia_sandbox_pool::capability_proof::CapabilityPath;
    if !crate::host_surface_gate::execution_enabled()
        || cognia_sandbox_pool::boot::require_active_proof(CapabilityPath::MemberDesktop).is_err()
        || (binding.viewer != binding.guard.owner_user_id
            && cognia_sandbox_pool::boot::require_active_proof(CapabilityPath::Assistance).is_err())
        || !switches.member_desktop
        || tenant_id.is_some_and(|tenant| tenant != binding.tenant)
        || (binding.viewer != binding.guard.owner_user_id
            && (!switches.assistance
                || (binding.mode == SessionMode::Control && !switches.assistance_input)))
    {
        return Err("assistance_disabled");
    }
    let user = crate::security_store::security_store()
        .and_then(|store| {
            store
                .active_oidc_device_person(&binding.tenant, device_id)
                .ok()
                .flatten()
        })
        .ok_or("assistance_viewer_identity_unbound")?;
    let person = crate::host_surface_gate::Person {
        org: user.org_id.to_string(),
        user: user.user_id.to_string(),
    };
    if person.org != binding.org || crate::standing::authority().revocation(&person).is_some() {
        return Err("assistance_recipient_mismatch");
    }
    binding.check(&person.user, device_id, std::time::Instant::now())
}

struct ViewerAdmission {
    session: String,
    device: String,
    tenant: Option<String>,
}

impl ViewerAdmission {
    fn valid(&self) -> bool {
        validate_assistance_ws_attach(&self.session, self.tenant.as_deref(), &self.device).is_ok()
    }
}
impl Drop for ViewerAdmission {
    fn drop(&mut self) {
        remove_assistance_guard(&self.session, &self.device);
    }
}
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use webrtc::data_channel::{DataChannel, DataChannelEvent};

/// The socket-ticket audience for viewer sockets.
pub const SOCKET_AUDIENCE: &str = "remote-desktop";
/// Largest binary message sent on a `cognia.rfb` channel. Browsers interoperate
/// on 16 KiB SCTP messages; larger ones are fragmented or refused.
pub const DC_CHUNK_BYTES: usize = 16 * 1024;
const PIPE_BYTES: usize = 64 * 1024;
const DC_EVENT_QUEUE: usize = 128;
const ATTACH_TIMEOUT: Duration = Duration::from_secs(10);
const DC_SEND_TIMEOUT: Duration = Duration::from_secs(15);
const DC_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// The socket path a viewer ticket is bound to.
pub fn socket_path(session_id: &str) -> String {
    format!("/ws/remote-desktop/{session_id}")
}

/// Session ids are Host-minted hex; anything else never names a session.
pub fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 64
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Whether a device may hold a remote desktop session in `mode` right now:
/// an active, non-service paired device that was never enrolled as an agent
/// worker (agents never drive external machines, ADR-0234), holding
/// `host.observe` to view or `host.admin` to control.
pub fn device_admitted(tenant_id: Option<&str>, device_id: &str, mode: SessionMode) -> bool {
    let Some(store) = crate::security_store::security_store() else {
        return false;
    };
    let tenant = match tenant_id {
        Some(tenant) => tenant.to_owned(),
        None => match store.active_device_tenant(device_id) {
            Ok(Some(tenant)) => tenant,
            _ => return false,
        },
    };
    // `list_devices` leaves out service devices, so a brain never matches.
    let active = store.list_devices(&tenant).is_ok_and(|devices| {
        devices
            .iter()
            .any(|device| device.device_id == device_id && device.status == "active")
    });
    if !active {
        return false;
    }
    let worker = store
        .list_worker_devices(&tenant)
        .map(|workers| workers.iter().any(|device| device.device_id == device_id))
        .unwrap_or(true);
    if worker {
        return false;
    }
    let capability = match mode {
        SessionMode::View => "host.observe",
        // In an organization the only sessions are of the member's own desktop,
        // which its guard checks. Administering the Host is not needed for it.
        SessionMode::Control
            if crate::deployment::deployment_mode()
                == crate::deployment::DeploymentMode::MultiTenant =>
        {
            "host.observe"
        }
        SessionMode::Control => "host.admin",
    };
    store
        .has_capability(&tenant, device_id, capability)
        .unwrap_or(false)
}

/// The principal a paired device acts as. Its admission is re-read from the
/// pairing store every time the session checks it.
pub fn device_principal(tenant_id: Option<String>, device_id: &str) -> Principal {
    let device = device_id.to_owned();
    Principal::device(
        device_id,
        Arc::new(move |mode| device_admitted(tenant_id.as_deref(), &device, mode)),
    )
}

fn attach_to_host(principal: &Principal, session_id: &str, stream: ViewerStream) -> Result<(), RemoteDesktopError> {
    let state = installed()?;
    state.host()?.attach_viewer(principal, session_id, stream)
}

fn attach_status(error: &RemoteDesktopError) -> StatusCode {
    match error.code {
        "remote_desktop_session_not_found" => StatusCode::NOT_FOUND,
        "remote_desktop_forbidden" => StatusCode::FORBIDDEN,
        "remote_desktop_session_attached" => StatusCode::CONFLICT,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

#[derive(Debug, Deserialize)]
pub struct RemoteDesktopSocketQuery {
    ticket: String,
}

/// `GET /ws/remote-desktop/{session_id}?ticket=…`. The ticket is the only
/// gate (it is device-bound and path-bound); the attach is refused before the
/// upgrade so the client sees why.
pub async fn ws_remote_desktop_handler(
    ws: WebSocketUpgrade,
    Path(session_id): Path<String>,
    Query(query): Query<RemoteDesktopSocketQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let origin = crate::web_origin::cross_origin_header(&headers);
    if !valid_session_id(&session_id) {
        return crate::api::public_error_response(
            StatusCode::NOT_FOUND,
            "remote_desktop_session_not_found",
            "no such remote desktop session",
            false,
            serde_json::json!({}),
        );
    }
    let Some(store) = crate::security_store::security_store() else {
        return crate::api::public_error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "security_store_unavailable",
            "the security database is unavailable",
            true,
            serde_json::json!({}),
        );
    };
    let binding = match store.redeem_socket_ticket(
        &query.ticket,
        &socket_path(&session_id),
        SOCKET_AUDIENCE,
        unix_time_secs(),
    ) {
        Ok(binding) => binding,
        Err(_) => {
            return crate::api::public_error_response(
                StatusCode::UNAUTHORIZED,
                "invalid_socket_ticket",
                "remote desktop socket ticket is invalid, expired, or already used",
                false,
                serde_json::json!({}),
            );
        }
    };
    let tenant_id = binding.tenant_id.clone();
    let device_id = binding.device_id.clone();
    let principal = device_principal(Some(binding.tenant_id), &binding.device_id);
    let native_frames = installed()
        .and_then(|state| state.host()?.native_frame_session(&principal, &session_id))
        .unwrap_or(false);
    // Subscribe BEFORE checking live origin and attaching to the host so an
    // origin removal during upgrade cannot slip through (B08).
    let closures = crate::standing::authority().closures();
    if !crate::web_origin::allows_live_origin(origin.as_deref()) {
        return crate::api::public_error_response(
            StatusCode::FORBIDDEN,
            "browser_origin_removed",
            "browser origin was removed from Browser Access",
            false,
            serde_json::json!({}),
        );
    }
    if let Err(code) = validate_assistance_ws_attach(&session_id, Some(&tenant_id), &device_id) {
        return crate::api::public_error_response(
            StatusCode::FORBIDDEN,
            code,
            "assistance privacy guard refused remote desktop stream attachment",
            false,
            serde_json::json!({}),
        );
    }
    let (viewer, host_end) = tokio::io::duplex(PIPE_BYTES);
    if let Err(error) = attach_to_host(&principal, &session_id, Box::new(host_end)) {
        return crate::api::public_error_response(
            attach_status(&error),
            error.code,
            "the remote desktop session cannot be attached",
            false,
            serde_json::json!({}),
        );
    }
    ws.protocols(["binary"])
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| {
            pump_socket(
                socket,
                viewer,
                native_frames,
                tenant_id,
                device_id,
                session_id,
                origin,
                closures,
            )
        })
}

/// Binary WebSocket frames ⇄ the bridge's pipe. A text frame is a protocol
/// violation for an RFB viewer and ends the stream.
async fn pump_socket(
    socket: WebSocket,
    io: DuplexStream,
    native_frames: bool,
    tenant_id: String,
    device_id: String,
    session_id: String,
    origin: Option<String>,
    mut closures: tokio::sync::broadcast::Receiver<crate::standing::SocketClosure>,
) {
    let admission = ViewerAdmission {
        session: session_id,
        device: device_id.clone(),
        tenant: Some(tenant_id.clone()),
    };
    if !admission.valid() {
        return;
    }
    let (mut sink, mut stream) = socket.split();
    if !crate::web_origin::allows_live_origin(origin.as_deref()) {
        let _ = sink
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 1008,
                reason: "browser_origin_removed".into(),
            })))
            .await;
        return;
    }
    let (mut reader, mut writer) = tokio::io::split(io);
    let (pong_tx, mut pong_rx) = tokio::sync::mpsc::channel::<axum::body::Bytes>(8);
    let last_inbound = std::sync::Arc::new(parking_lot::Mutex::new(tokio::time::Instant::now()));
    let last_inbound_out = std::sync::Arc::clone(&last_inbound);
    let close_reason: Option<&'static str> = {
        let inbound = async {
            while let Some(Ok(message)) = stream.next().await {
                *last_inbound.lock() = tokio::time::Instant::now();
                match message {
                    Message::Binary(bytes) => {
                        if !admission.valid() || writer.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                    Message::Close(_) | Message::Text(_) => break,
                    Message::Ping(payload) => {
                        let _ = pong_tx.try_send(payload);
                    }
                    Message::Pong(_) => {}
                }
            }
        };
        let sink_ref = &mut sink;
        let outbound = async {
            let mut buffer = vec![0; PIPE_BYTES];
            let mut ping_interval = tokio::time::interval_at(
                tokio::time::Instant::now() + super::ws_common::WS_PING_INTERVAL,
                super::ws_common::WS_PING_INTERVAL,
            );
            ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                if native_frames {
                    tokio::select! {
                        biased;
                        Some(payload) = pong_rx.recv() => {
                            if sink_ref.send(Message::Pong(payload)).await.is_err() {
                                break;
                            }
                        }
                        _ = ping_interval.tick() => {
                            if last_inbound_out.lock().elapsed() >= super::ws_common::WS_IDLE_TIMEOUT {
                                let _ = sink_ref.send(super::ws_common::close_message(1001, "idle_timeout")).await;
                                break;
                            }
                            if sink_ref.send(Message::Ping(Vec::new().into())).await.is_err() {
                                break;
                            }
                        }
                        frame_res = cognia_remote_desktop::frames::read_frame(&mut reader) => {
                            match frame_res {
                                Ok(frame) => {
                                    if !admission.valid() || sink_ref.send(Message::Binary(frame.into())).await.is_err() {
                                        break;
                                    }
                                }
                                Err(_) => {
                                    let _ = sink_ref.send(Message::Close(None)).await;
                                    break;
                                }
                            }
                        }
                    }
                    continue;
                }
                tokio::select! {
                    biased;
                    Some(payload) = pong_rx.recv() => {
                        if sink_ref.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    _ = ping_interval.tick() => {
                        if last_inbound_out.lock().elapsed() >= super::ws_common::WS_IDLE_TIMEOUT {
                            let _ = sink_ref.send(super::ws_common::close_message(1001, "idle_timeout")).await;
                            break;
                        }
                        if sink_ref.send(Message::Ping(Vec::new().into())).await.is_err() {
                            break;
                        }
                    }
                    read_res = reader.read(&mut buffer) => {
                        match read_res {
                            Ok(0) | Err(_) => {
                                let _ = sink_ref.send(Message::Close(None)).await;
                                break;
                            }
                            Ok(read) => {
                                if !admission.valid() { break; }
                                if sink_ref
                                    .send(Message::Binary(buffer[..read].to_vec().into()))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        };
        let revoked = async {
            let mut authorization = tokio::time::interval(std::time::Duration::from_secs(1));
            authorization.tick().await;
            let mut closures_open = true;
            loop {
                tokio::select! {
                    closure = closures.recv(), if closures_open => {
                        match closure {
                            Ok(closure) => {
                                if closure.closes_origin(origin.as_deref()) {
                                    break "browser_origin_removed";
                                }
                                if closure.closes(&device_id, None) {
                                    break crate::device_lifecycle::close_reason(&tenant_id, &device_id);
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                if !crate::web_origin::allows_live_origin(origin.as_deref()) {
                                    break "browser_origin_removed";
                                }
                                if !crate::device_lifecycle::still_authorized(&tenant_id, &device_id) {
                                    break crate::device_lifecycle::close_reason(&tenant_id, &device_id);
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                closures_open = false;
                            }
                        }
                    }
                    _ = authorization.tick() => {
                        if !admission.valid() { break "assistance_expired_or_revoked"; }
                        if !crate::web_origin::allows_live_origin(origin.as_deref()) {
                            break "browser_origin_removed";
                        }
                        if !crate::device_lifecycle::still_authorized(&tenant_id, &device_id) {
                            break crate::device_lifecycle::close_reason(&tenant_id, &device_id);
                        }
                    }
                }
            }
        };
        tokio::select! {
            _ = inbound => None,
            _ = outbound => None,
            reason = revoked => Some(reason),
        }
    };
    if let Some(reason) = close_reason {
        let _ = sink
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 1008,
                reason: reason.into(),
            })))
            .await;
    }
}

fn unix_time_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// The upstream DataChannel trait is sealed; this small boundary lets the
// tests drive the real attach and pump code with a fake channel.
#[async_trait::async_trait]
trait RfbChannel: Send + Sync {
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()>;
    async fn send_text(&self, text: &str) -> webrtc::error::Result<()>;
    async fn poll(&self) -> Option<DataChannelEvent>;
    async fn close(&self) -> webrtc::error::Result<()>;
    fn max_chunk_bytes(&self) -> usize {
        DC_CHUNK_BYTES
    }
}

#[async_trait::async_trait]
impl<T: DataChannel + ?Sized> RfbChannel for T {
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        DataChannel::send(self, data).await
    }
    async fn send_text(&self, text: &str) -> webrtc::error::Result<()> {
        DataChannel::send_text(self, text).await
    }
    async fn poll(&self) -> Option<DataChannelEvent> {
        DataChannel::poll(self).await
    }
    async fn close(&self) -> webrtc::error::Result<()> {
        DataChannel::close(self).await
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum ControlMessage {
    Attach {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

/// A `cognia.rfb` channel from the peer signaling bound to `device_id`.
pub(crate) async fn proxy_rfb_datachannel(channel: Arc<dyn DataChannel>, tag: DataChannelTag, device_id: String) {
    let principal = device_principal(None, &device_id);
    serve_rfb_channel(
        channel,
        &tag,
        ATTACH_TIMEOUT,
        device_id,
        move |session_id, stream| attach_to_host(&principal, session_id, stream),
    )
    .await;
}

/// Degraded-FPS `cognia.rfb` fallback bridged over the Signaling Relay byte-stream
/// multiplexer (D2.1). Reuses `serve_rfb_channel` with the exact same attach/lease
/// enforcement while pacing frames through `RelayMuxStream`.
pub(crate) async fn proxy_rfb_relay_mux(
    stream: Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>,
    device_id: String,
) {
    let tag = DataChannelTag {
        label: "cognia.rfb".to_string(),
        stream_id: u16::try_from(stream.stream_id).ok(),
        handle: usize::try_from(stream.stream_id).unwrap_or(0),
    };
    let adapter = Arc::new(RelayMuxRfbChannel::new(stream));
    let principal = device_principal(None, &device_id);
    serve_rfb_channel(
        adapter,
        &tag,
        ATTACH_TIMEOUT,
        device_id,
        move |session_id, host_stream| attach_to_host(&principal, session_id, host_stream),
    )
    .await;
}

struct RelayMuxRfbChannel {
    stream: Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>,
    closed_emitted: std::sync::atomic::AtomicBool,
}

impl RelayMuxRfbChannel {
    fn new(stream: Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>) -> Self {
        Self {
            stream,
            closed_emitted: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

#[async_trait::async_trait]
impl RfbChannel for RelayMuxRfbChannel {
    fn max_chunk_bytes(&self) -> usize {
        self.stream.max_chunk_bytes()
    }
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        self.stream
            .send(&data, false, DC_SEND_TIMEOUT)
            .await
            .map_err(|error| webrtc::error::Error::Other(error.to_string()))
    }
    async fn send_text(&self, text: &str) -> webrtc::error::Result<()> {
        self.stream
            .send(text.as_bytes(), true, DC_SEND_TIMEOUT)
            .await
            .map_err(|error| webrtc::error::Error::Other(error.to_string()))
    }
    async fn poll(&self) -> Option<DataChannelEvent> {
        match self.stream.recv().await {
            Some(msg) => Some(DataChannelEvent::OnMessage(
                webrtc::data_channel::RTCDataChannelMessage {
                    is_string: msg.is_text,
                    data: bytes::BytesMut::from(msg.bytes.as_slice()),
                },
            )),
            None => {
                if self
                    .closed_emitted
                    .swap(true, std::sync::atomic::Ordering::AcqRel)
                {
                    None
                } else {
                    Some(DataChannelEvent::OnClose)
                }
            }
        }
    }
    async fn close(&self) -> webrtc::error::Result<()> {
        self.stream.close(None).await;
        Ok(())
    }
}

async fn serve_rfb_channel<C, A>(
    channel: Arc<C>,
    tag: &DataChannelTag,
    attach_timeout: Duration,
    device_id: String,
    attach: A,
) where
    C: RfbChannel + ?Sized + 'static,
    A: FnOnce(&str, ViewerStream) -> Result<(), RemoteDesktopError>,
{
    let (events_tx, mut events) = tokio::sync::mpsc::channel(DC_EVENT_QUEUE);
    let poller = Arc::clone(&channel);
    let event_pump = tokio::spawn(async move {
        while let Some(event) = poller.poll().await {
            if events_tx.try_send(event).is_err() {
                log::warn!("remote desktop data channel event queue overflowed; closing it");
                let _ = tokio::time::timeout(DC_CLOSE_TIMEOUT, poller.close()).await;
                break;
            }
        }
    });

    let session_id = match tokio::time::timeout(attach_timeout, first_attach(&mut events)).await {
        Ok(Ok(Some(session_id))) => session_id,
        Ok(Ok(None)) => {
            event_pump.abort();
            return;
        }
        Ok(Err(code)) => {
            refuse(channel.as_ref(), tag, code, &mut events).await;
            event_pump.abort();
            return;
        }
        Err(_) => {
            refuse(channel.as_ref(), tag, "remote_desktop_ticket_expired", &mut events).await;
            event_pump.abort();
            return;
        }
    };
    let (viewer, host_end) = tokio::io::duplex(PIPE_BYTES);
    if let Err(code) = validate_assistance_ws_attach(&session_id, None, &device_id) {
        refuse(channel.as_ref(), tag, code, &mut events).await;
        event_pump.abort();
        return;
    }
    if let Err(error) = attach(&session_id, Box::new(host_end)) {
        refuse(channel.as_ref(), tag, error.code, &mut events).await;
        event_pump.abort();
        return;
    }
    let admission = ViewerAdmission {
        session: session_id,
        device: device_id,
        tenant: None,
    };
    if channel.send_text(r#"{"type":"attached"}"#).await.is_err() {
        event_pump.abort();
        return;
    }
    log::info!("remote desktop data channel attached ({tag})");
    let (mut reader, mut writer) = tokio::io::split(viewer);
    let sender = Arc::clone(&channel);
    // Awaited sends: the channel's send buffer pushes back through the pipe
    // and the bridge to the server, instead of queueing frames without bound.
    let max_chunk_bytes = sender.max_chunk_bytes().max(1);
    let downstream = async {
        let mut buffer = vec![0; PIPE_BYTES];
        loop {
            let read = match reader.read(&mut buffer).await {
                Ok(0) | Err(_) => return,
                Ok(read) => read,
            };
            for chunk in buffer[..read].chunks(max_chunk_bytes) {
                if !admission.valid() {
                    return;
                }
                let send = sender.send(bytes::BytesMut::from(chunk));
                match tokio::time::timeout(DC_SEND_TIMEOUT, send).await {
                    Ok(Ok(())) => {}
                    _ => return,
                }
            }
        }
    };
    let upstream = async {
        while let Some(event) = events.recv().await {
            match event {
                DataChannelEvent::OnMessage(message) if !message.is_string => {
                    if !admission.valid() || writer.write_all(&message.data).await.is_err() {
                        return;
                    }
                }
                // Only the attach is text; anything after it is a violation.
                DataChannelEvent::OnMessage(_) => return,
                DataChannelEvent::OnClose | DataChannelEvent::OnError => return,
                _ => {}
            }
        }
    };
    tokio::select! {
        _ = downstream => {}
        _ = upstream => {}
        _ = async {
            while admission.valid() { tokio::time::sleep(Duration::from_secs(1)).await; }
        } => {}
    }
    log::info!("remote desktop data channel detached ({tag})");
    close_and_drain(channel.as_ref(), &mut events).await;
    event_pump.abort();
}

/// Wait for the attach message: `Ok(None)` when the channel closed first,
/// `Err(code)` for anything that is not a well-formed attach.
async fn first_attach(
    events: &mut tokio::sync::mpsc::Receiver<DataChannelEvent>,
) -> Result<Option<String>, &'static str> {
    while let Some(event) = events.recv().await {
        match event {
            DataChannelEvent::OnMessage(message) if message.is_string => {
                let ControlMessage::Attach { session_id } =
                    serde_json::from_slice(&message.data).map_err(|_| "remote_desktop_protocol_invalid")?;
                if !valid_session_id(&session_id) {
                    return Err("remote_desktop_session_not_found");
                }
                return Ok(Some(session_id));
            }
            DataChannelEvent::OnMessage(_) => return Err("remote_desktop_protocol_invalid"),
            DataChannelEvent::OnClose | DataChannelEvent::OnError => return Ok(None),
            _ => {}
        }
    }
    Ok(None)
}

async fn refuse<C: RfbChannel + ?Sized>(
    channel: &C,
    tag: &DataChannelTag,
    code: &str,
    events: &mut tokio::sync::mpsc::Receiver<DataChannelEvent>,
) {
    log::info!("remote desktop data channel refused ({tag}): {code}");
    let message = serde_json::json!({"type": "error", "code": code}).to_string();
    let _ = tokio::time::timeout(DC_SEND_TIMEOUT, channel.send_text(&message)).await;
    close_and_drain(channel, events).await;
}

/// Close, then wait (bounded) for the stack to report it, so the channel's
/// handle is not dropped before its close event arrives.
async fn close_and_drain<C: RfbChannel + ?Sized>(
    channel: &C,
    events: &mut tokio::sync::mpsc::Receiver<DataChannelEvent>,
) {
    let _ = tokio::time::timeout(DC_CLOSE_TIMEOUT, channel.close()).await;
    let _ = tokio::time::timeout(DC_CLOSE_TIMEOUT, async {
        while let Some(event) = events.recv().await {
            if matches!(event, DataChannelEvent::OnClose) {
                break;
            }
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
    use webrtc::data_channel::RTCDataChannelMessage;

    #[derive(Default)]
    struct FakeChannel {
        /// `(is_text, bytes)` in send order.
        sent: Mutex<Vec<(bool, Vec<u8>)>>,
        closed: AtomicBool,
        events: tokio::sync::Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<DataChannelEvent>>>,
        sent_signal: tokio::sync::Notify,
    }

    #[async_trait::async_trait]
    impl RfbChannel for FakeChannel {
        async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
            self.sent.lock().push((false, data.to_vec()));
            self.sent_signal.notify_waiters();
            Ok(())
        }
        async fn send_text(&self, text: &str) -> webrtc::error::Result<()> {
            self.sent.lock().push((true, text.as_bytes().to_vec()));
            self.sent_signal.notify_waiters();
            Ok(())
        }
        async fn poll(&self) -> Option<DataChannelEvent> {
            let mut events = self.events.lock().await;
            match events.as_mut() {
                Some(events) => events.recv().await,
                None => std::future::pending().await,
            }
        }
        async fn close(&self) -> webrtc::error::Result<()> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    fn fake_channel() -> (Arc<FakeChannel>, tokio::sync::mpsc::UnboundedSender<DataChannelEvent>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let channel = FakeChannel {
            events: tokio::sync::Mutex::new(Some(rx)),
            ..FakeChannel::default()
        };
        (Arc::new(channel), tx)
    }

    fn text(value: &str) -> DataChannelEvent {
        DataChannelEvent::OnMessage(RTCDataChannelMessage {
            is_string: true,
            data: bytes::BytesMut::from(value.as_bytes()),
        })
    }

    fn binary(value: &[u8]) -> DataChannelEvent {
        DataChannelEvent::OnMessage(RTCDataChannelMessage {
            is_string: false,
            data: bytes::BytesMut::from(value),
        })
    }

    fn tag() -> DataChannelTag {
        DataChannelTag {
            label: "cognia.rfb".into(),
            stream_id: Some(5),
            handle: 1,
        }
    }

    fn texts(channel: &FakeChannel) -> Vec<String> {
        channel
            .sent
            .lock()
            .iter()
            .filter(|(is_text, _)| *is_text)
            .map(|(_, bytes)| String::from_utf8(bytes.clone()).unwrap())
            .collect()
    }

    /// The codes of every `{"type":"error"}` message sent.
    fn errors(channel: &FakeChannel) -> Vec<String> {
        texts(channel)
            .iter()
            .map(|text| serde_json::from_str::<serde_json::Value>(text).unwrap())
            .filter(|value| value["type"] == "error")
            .map(|value| value["code"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn session_ids_and_paths_are_strict() {
        assert!(valid_session_id("0123456789abcdef0123456789abcdef"));
        assert!(!valid_session_id(""));
        assert!(!valid_session_id("../ws/terminal"));
        assert!(!valid_session_id("ABCDEF"));
        assert!(!valid_session_id(&"a".repeat(65)));
        assert_eq!(socket_path("abc"), "/ws/remote-desktop/abc");
        let query: RemoteDesktopSocketQuery = serde_urlencoded::from_str("ticket=one").unwrap();
        assert_eq!(query.ticket, "one");
        assert!(serde_urlencoded::from_str::<RemoteDesktopSocketQuery>("").is_err());
    }

    #[test]
    fn native_ticket_for_another_target_session_is_refused_and_original_remains_single_use() {
        let store = crate::security_store::SecurityStore::in_memory().unwrap();
        let challenge = store.issue_challenge("tenant", 100, 60).unwrap();
        let invitation = store
            .create_owner_invitation("tenant", "local-trust-root", 100, 60)
            .unwrap();
        store
            .register_owner_device(
                "tenant",
                &invitation,
                &challenge.id,
                &challenge.nonce,
                "observer",
                "Observer",
                "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
                "thumb-observer",
                100
            )
            .unwrap();
        let first = socket_path("0123456789abcdef");
        let other_target = socket_path("fedcba9876543210");
        let ticket = store
            .issue_socket_ticket("tenant", "observer", &first, SOCKET_AUDIENCE, 101, 30)
            .unwrap();
        assert!(store
            .redeem_socket_ticket(&ticket, &other_target, SOCKET_AUDIENCE, 102)
            .is_err());
        assert_eq!(
            store
                .redeem_socket_ticket(&ticket, &first, SOCKET_AUDIENCE, 102)
                .unwrap()
                .device_id,
            "observer"
        );
        assert!(store
            .redeem_socket_ticket(&ticket, &first, SOCKET_AUDIENCE, 102)
            .is_err());
    }

    #[test]
    fn refusals_map_to_http_statuses() {
        for (code, status) in [
            ("remote_desktop_session_not_found", StatusCode::NOT_FOUND),
            ("remote_desktop_forbidden", StatusCode::FORBIDDEN),
            ("remote_desktop_session_attached", StatusCode::CONFLICT),
            ("remote_desktop_host_unavailable", StatusCode::SERVICE_UNAVAILABLE),
        ] {
            assert_eq!(attach_status(&RemoteDesktopError::new(code)), status, "{code}");
        }
    }

    #[test]
    fn without_a_security_store_no_device_is_admitted() {
        // The test binary never installs one here, so admission fails closed.
        if crate::security_store::security_store().is_none() {
            assert!(!device_admitted(None, "phone", SessionMode::View));
            assert!(!device_principal(None, "phone").admitted(SessionMode::View));
        }
        assert_eq!(device_principal(None, "phone").id(), "device:phone");
    }

    #[tokio::test]
    async fn an_attached_channel_relays_bytes_both_ways_in_bounded_chunks() {
        let (channel, events) = fake_channel();
        let (host_side, mut server) = tokio::io::duplex(PIPE_BYTES * 2);
        let host_side = Mutex::new(Some(host_side));
        let session = "0123456789abcdef".to_string();
        let attached = Arc::new(Mutex::new(None::<String>));
        let seen = attached.clone();
        let task = tokio::spawn({
            let channel = channel.clone();
            async move {
                serve_rfb_channel(
                    channel,
                    &tag(),
                    ATTACH_TIMEOUT,
                    "test-device".into(),
                    move |session_id, stream| {
                        *seen.lock() = Some(session_id.to_owned());
                        // Splice the bridge end to the test's "server" pipe.
                        let mut bridge = host_side.lock().take().unwrap();
                        tokio::spawn(async move {
                            let mut stream = stream;
                            let _ = tokio::io::copy_bidirectional(&mut stream, &mut bridge).await;
                        });
                        Ok(())
                    },
                )
                .await;
            }
        });
        events.send(DataChannelEvent::OnOpen).unwrap();
        events
            .send(text(&format!(r#"{{"type":"attach","sessionId":"{session}"}}"#)))
            .unwrap();
        // Server → viewer: 40 KiB arrives as 16 KiB messages.
        server.write_all(&vec![7u8; 40 * 1024]).await.unwrap();
        events.send(binary(b"client-init")).unwrap();
        let mut from_viewer = [0u8; 11];
        server.read_exact(&mut from_viewer).await.unwrap();
        assert_eq!(&from_viewer, b"client-init");
        for _ in 0..200 {
            let total: usize = channel
                .sent
                .lock()
                .iter()
                .filter(|(is_text, _)| !is_text)
                .map(|(_, bytes)| bytes.len())
                .sum();
            if total == 40 * 1024 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        {
            let sent = channel.sent.lock();
            let binary: Vec<_> = sent.iter().filter(|(is_text, _)| !is_text).collect();
            assert_eq!(binary.iter().map(|(_, b)| b.len()).sum::<usize>(), 40 * 1024);
            assert!(binary.iter().all(|(_, b)| b.len() <= DC_CHUNK_BYTES));
        }
        assert_eq!(texts(&channel), vec![r#"{"type":"attached"}"#]);
        assert_eq!(attached.lock().as_deref(), Some(session.as_str()));
        // A text message after the attach ends the stream.
        events.send(text("{}")).unwrap();
        events.send(DataChannelEvent::OnClose).unwrap();
        task.await.unwrap();
        assert!(channel.closed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_refused_attach_names_the_code_and_closes() {
        let (channel, events) = fake_channel();
        events
            .send(text(r#"{"type":"attach","sessionId":"abc"}"#))
            .unwrap();
        events.send(DataChannelEvent::OnClose).unwrap();
        serve_rfb_channel(
            channel.clone(),
            &tag(),
            ATTACH_TIMEOUT,
            "test-device".into(),
            |_, _| Err(RemoteDesktopError::new("remote_desktop_session_not_found")),
        )
        .await;
        assert_eq!(errors(&channel), vec!["remote_desktop_session_not_found"]);
        assert!(channel.closed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn malformed_or_late_attaches_are_refused_without_reaching_the_host() {
        for first in [binary(b"RFB"), text("not json"), text(r#"{"type":"attach","sessionId":"../x"}"#)] {
            let (channel, events) = fake_channel();
            events.send(first).unwrap();
            events.send(DataChannelEvent::OnClose).unwrap();
            serve_rfb_channel(
                channel.clone(),
                &tag(),
                ATTACH_TIMEOUT,
                "test-device".into(),
                |_, _| panic!("the host must not be asked"),
            )
            .await;
            assert_eq!(errors(&channel).len(), 1);
            assert!(channel.closed.load(Ordering::SeqCst));
        }
        let (channel, _events) = fake_channel();
        serve_rfb_channel(
            channel.clone(),
            &tag(),
            Duration::from_millis(20),
            "test-device".into(),
            |_, _| panic!("the host must not be asked"),
        )
        .await;
        assert_eq!(errors(&channel), vec!["remote_desktop_ticket_expired"]);
        // A channel that closes before attaching just ends.
        let (channel, events) = fake_channel();
        events.send(DataChannelEvent::OnClose).unwrap();
        serve_rfb_channel(
            channel.clone(),
            &tag(),
            ATTACH_TIMEOUT,
            "test-device".into(),
            |_, _| panic!("the host must not be asked"),
        )
        .await;
        assert!(texts(&channel).is_empty());
    }

    #[test]
    fn assistance_ws_attach_verifies_user_identity_not_device_id() {
        use cognia_remote_desktop::assistance::ProjectionScope;
        let sid = "assist-ws-user-id-test";
        let guard = AssistanceSessionGuard::new(
            sid,
            1,
            "usr_owner_a",
            ProjectionScope::IsolatedAssistanceGuest,
        );
        let now = std::time::Instant::now();
        let mut binding = AssistanceBinding {
            guard,
            tenant: "tenant".into(),
            org: "org".into(),
            viewer: "usr_owner_a".into(),
            device: "dev_owner_macbook".into(),
            mode: SessionMode::View,
            expires: now + Duration::from_secs(30),
            live: Arc::new(|| true),
        };
        assert_eq!(
            binding.check("", "dev_owner_macbook", now),
            Err("assistance_recipient_mismatch")
        );
        assert_eq!(
            binding.check("dev_owner_macbook", "dev_owner_macbook", now),
            Err("assistance_recipient_mismatch")
        );
        assert_eq!(
            binding.check("usr_owner_a", "dev_owner_macbook", now),
            Ok(())
        );
        assert!(binding
            .check("usr_owner_a", "dev_owner_macbook", binding.expires)
            .is_err());
        binding.viewer = "helper".into();
        assert_eq!(
            binding.check("helper", "dev_owner_macbook", now),
            Err("assistance_observe_not_authorized")
        );
        binding.guard.permissions.observe = true;
        binding.mode = SessionMode::Control;
        assert_eq!(
            binding.check("helper", "dev_owner_macbook", now),
            Err("assistance_input_not_authorized")
        );
        binding.mode = SessionMode::View;
        let sid = "ca9a9b4";
        register_assistance_guard(sid, binding).unwrap();
        remove_assistance_guard(sid, "unrelated");
        assert!(ASSISTANCE_GUARDS.lock().contains_key(sid));
        remove_assistance_guard(sid, "dev_owner_macbook");
        assert!(!ASSISTANCE_GUARDS.lock().contains_key(sid));
    }
}
