//! Long-lived signaling-rendezvous WebSocket client. ADR-0021.
//!
//! One task per paired device that owns:
//! - the outbound WSS connection to the public signaling rendezvous,
//! - the `PeerSession` (created on receipt of `rtc:offer`),
//! - the dispatcher that bridges the resulting DataChannel to
//!   `companion_api::remote_execution` + `EventBus`,
//! - and, since ADR-0170, the **relay data lane**: a peer whose `hello`
//!   announces `relay: true` gets its dispatcher the moment it is
//!   authenticated, writing through a [`DataCarrier`] that uses the
//!   DataChannel when one is open and otherwise hands each frame back to
//!   this task to be sealed into a `data` envelope. A phone behind a
//!   symmetric NAT, or a browser that never completes ICE, therefore has
//!   full RPC + event service from the first round trip.
//!
//! Reconnect policy mirrors the Discord-gateway pattern used elsewhere
//! in the codebase (`lib/connectors/adapters/discord/gateway-client.ts`):
//! full-jitter exponential backoff capped at 60 s, reset on first
//! successful `subscribed` reply.
//!
//! Cancellation is driven by a `tokio::sync::watch::Receiver<bool>` — the
//! `SignalingHub` flips the flag when the device is unpaired or the user
//! disables the WebRTC tier; the task observes the change at the next
//! `select!` poll and unwinds cleanly.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use cognia_signaling_core::{
    limits::{
        max_frame_bytes, TokenBucket, DATA_BYTE_RATE_CAPACITY, DATA_BYTE_RATE_REFILL_PER_SEC,
        DATA_RATE_CAPACITY, DATA_RATE_REFILL_PER_SEC, SIGNAL_RATE_CAPACITY,
        SIGNAL_RATE_REFILL_PER_SEC,
    },
    proto::{
        ClientFrame, EnvelopeKind, PeerRole, PeerSnapshot, RelayLane, RoomDescriptor, ServerFrame,
        SignalingEnvelope, SubscribeProof,
    },
    protocol::{validate_room_descriptor, verify_peer_session_proof},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use webrtc::peer_connection::{RTCIceCandidateInit, RTCIceServer, RTCPeerConnectionState};

use super::carrier::{DataCarrier, RelayFrame, RELAY_OUTBOUND_QUEUE};
use cognia_companion_connectivity::signaling::binary_data::{
    compute_session_epoch_tag, decode_binary_mux_frame, decrypt_binary_data_frame,
    derive_binary_data_direction_material, encode_binary_mux_frame, encrypt_binary_data_frame,
    is_binary_data_frame, is_sensitive_json_payload, BinaryDataKind, BinaryDataDirectionMaterial,
    BinaryDataReplayWindow,
};
use cognia_companion_connectivity::signaling::relay_mux::{
    RelayMuxChannel, RelayMuxFrame, RelayMuxHub,
};

/// Relay data pause when a `relay_quota_exceeded` refusal names no reset time.
const RELAY_QUOTA_DEFAULT_PAUSE_MS: u64 = 15 * 60 * 1000;
use super::dispatch::spawn as spawn_dispatcher;
use super::envelope::{
    build_envelope, build_subscribe_proof, now_ms, verify_and_decrypt_envelope, EnvelopeError,
    EphemeralKey, SignalingIdentity, StrictReplayWindow,
};
use super::peer::{
    PeerCallbacks, PeerSession, ICE_QUEUE_CAPACITY, INBOUND_FRAME_QUEUE_CAPACITY,
    STATE_QUEUE_CAPACITY,
};
use super::{DeviceTier, TierWriter};
use crate::SharedState;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DataChannelAdapter {
    Dispatch,
    Terminal,
    RemoteDesktop,
}

struct DataChannelSurface {
    label: &'static str,
    adapter: DataChannelAdapter,
    capability: &'static str,
    execution: bool,
}

// There is no separate browser/events channel: those frames share Dispatch.
// RPC frames still enter remote_execution; its event/media half also needs
// host.observe before the dispatcher attaches, just like the events ticket.
const DATA_CHANNEL_SURFACES: &[DataChannelSurface] = &[
    DataChannelSurface { label: super::peer::DATACHANNEL_LABEL, adapter: DataChannelAdapter::Dispatch, capability: "host.observe", execution: false },
    DataChannelSurface { label: super::peer::TERMINAL_DATACHANNEL_LABEL, adapter: DataChannelAdapter::Terminal, capability: "terminal.open", execution: true },
    DataChannelSurface { label: super::peer::RFB_DATACHANNEL_LABEL, adapter: DataChannelAdapter::RemoteDesktop, capability: "host.observe", execution: true },
];

fn datachannel_surface(label: &str) -> Option<&'static DataChannelSurface> {
    DATA_CHANNEL_SURFACES.iter().find(|surface| surface.label == label)
}

pub(super) async fn authorize_datachannel(label: &str, device_id: &str) -> Result<(), cognia_problem::Problem> {
    let surface = datachannel_surface(label).ok_or_else(|| cognia_problem::Problem::with_status(
        axum::http::StatusCode::FORBIDDEN, "host_surface_forbidden", "unclassified DataChannel"))?;
    // Single-user never reads identity/standing. Observation channels still
    // need their real tenant/person when execution is disabled; skipping this
    // lookup would make the otherwise available control plane unusable.
    let tenant_id = if crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant {
        crate::security_store::security_store()
            .and_then(|store| store.active_device_tenant(device_id).ok().flatten())
            .unwrap_or_default()
    } else { String::new() };
    let principal = crate::middleware::DeviceContext {
        device_id: device_id.to_string(), tenant_id, scope: "device".into(),
        granted_scopes: vec![], authorization_capabilities: None,
    };
    if matches!(surface.adapter, DataChannelAdapter::RemoteDesktop)
        && crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant {
        crate::host_surface_gate::authorize_member_viewer(&principal, true).await?;
        if !crate::ws_remote_desktop::has_bound_viewer(&principal.tenant_id, device_id) {
            return Err(cognia_problem::Problem::with_status(axum::http::StatusCode::FORBIDDEN,
                "assistance_guard_required", "viewer binding required"));
        }
        return Ok(());
    }
    crate::host_surface_gate::authorize_channel(surface.capability, surface.execution, &principal).await
}

/// The only byte-stream adapter attachment point in signaling. Authentication
/// by the role keys does not replace Host standing or the execution switch.
async fn attach_direct_datachannel(
    channel: Arc<dyn webrtc::data_channel::DataChannel>, tag: super::peer::DataChannelTag,
    device_id: String, state: SharedState,
) {
    if let Err(error) = authorize_datachannel(&tag.label, &device_id).await {
        log::warn!("signaling::client: DataChannel {} refused: {}", tag.label, error.code);
        let _ = channel.close().await;
        return;
    }
    match datachannel_surface(&tag.label).map(|surface| surface.adapter) {
        Some(DataChannelAdapter::Terminal) => crate::ws_terminal::proxy_terminal_datachannel(channel, tag, device_id, state).await,
        Some(DataChannelAdapter::RemoteDesktop) => crate::ws_remote_desktop::proxy_rfb_datachannel(channel, tag, device_id).await,
        _ => { let _ = channel.close().await; }
    }
}

/// Reconnect backoff schedule (ms). Index = attempt count (capped). Matches
/// `SIGNALING_BACKOFF_MS` in `lib/signaling/types.ts`.
const BACKOFF_MS: &[u64] = &[1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/// Ceiling for a relay that is answering, but answering "no".
///
/// A WebSocket handshake refused with an HTTP status is a *configuration*
/// failure, not an outage: the URL is not a signaling endpoint, or this device
/// is not allowed on it. Nothing the client does differently in 30 seconds will
/// change that, and with one task per paired device the 30 s schedule turns a
/// mis-set `signalingUrl` into a permanent log firehose — which is exactly what
/// an undeployed `wss://…/signaling` produces today. Backing off to five
/// minutes keeps the retry alive (a relay deployed later is still picked up)
/// while making the wrong configuration quiet enough to read past.
const REJECTED_BACKOFF_MS: u64 = 300_000;

/// How often to re-log an unchanged, repeating failure at `warn`.
///
/// The first failure and every tenth after it are loud; the rest drop to
/// `debug`. Without this the same two lines repeat forever and bury everything
/// else in the log.
const REPEAT_LOG_EVERY: usize = 10;

const HEALTHY_RESET_AFTER: Duration = Duration::from_secs(60);
const MAX_PENDING_REMOTE_ICE: usize = 256;
const PENDING_REMOTE_ICE_TTL: Duration = Duration::from_secs(30);

#[derive(Default)]
struct PendingRemoteIce {
    candidates: VecDeque<(Instant, RTCIceCandidateInit)>,
}

impl PendingRemoteIce {
    fn push(&mut self, candidate: RTCIceCandidateInit) -> Result<(), SessionError> {
        self.push_at(candidate, Instant::now())
    }

    fn push_at(
        &mut self,
        candidate: RTCIceCandidateInit,
        now: Instant,
    ) -> Result<(), SessionError> {
        self.remove_expired(now);
        if self.candidates.len() >= MAX_PENDING_REMOTE_ICE {
            return Err(SessionError::Protocol(
                "pending remote ICE queue overflow".into(),
            ));
        }
        self.candidates.push_back((now, candidate));
        Ok(())
    }

    fn drain(&mut self) -> Vec<RTCIceCandidateInit> {
        self.drain_at(Instant::now())
    }

    fn drain_at(&mut self, now: Instant) -> Vec<RTCIceCandidateInit> {
        self.remove_expired(now);
        self.candidates
            .drain(..)
            .map(|(_, candidate)| candidate)
            .collect()
    }

    fn clear(&mut self) {
        self.candidates.clear();
    }

    fn remove_expired(&mut self, now: Instant) {
        while self.candidates.front().is_some_and(|(received_at, _)| {
            now.saturating_duration_since(*received_at) > PENDING_REMOTE_ICE_TTL
        }) {
            self.candidates.pop_front();
        }
    }
}

/// Configuration passed to one signaling client task.
#[derive(Clone)]
pub struct ClientConfig {
    pub signaling_url: String,
    pub rendezvous_id: String,
    pub room_descriptor: RoomDescriptor,
    pub signaling_key_ref: String,
    pub signing_private_key: String,
    pub device_id: String,
    /// ICE servers used by the desktop peer. STUN and optional TURN.
    pub ice_servers: Vec<RTCIceServer>,
    /// Handle the task uses to push its current [`DeviceTier`] into the
    /// hub's shared snapshot.
    pub tier_writer: TierWriter,
    /// Present for a one-shot pairing room (ADR-0170): the peer has no
    /// identity yet, so the only thing this session answers is `pair.http`
    /// over the relay data lane. No dispatcher, no DataChannel.
    pub pairing: Option<Arc<super::pairing::PairingRoom>>,
}

/// Spawn a signaling client task. The returned watch-sender allows the
/// caller to cancel the task by sending `true`; the corresponding watch-
/// receiver is observed at every `select!` poll.
pub fn spawn(config: ClientConfig, state: SharedState) -> ClientHandle {
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let join = tokio::spawn(run_with_reconnect(config.clone(), state, cancel_rx));
    ClientHandle {
        config,
        cancel_tx,
        join,
    }
}

/// Handle to a running signaling client. Drop the handle to keep the task
/// running; call [`shutdown`] (or simply drop after sending `true`) to
/// stop it. The dispatch host is resolved per-message from the shared
/// `SharedState` (see `signaling::dispatch`), so the task outlives any one
/// host and works in the desktop, headless, and harness processes alike.
pub struct ClientHandle {
    pub config: ClientConfig,
    cancel_tx: watch::Sender<bool>,
    join: tokio::task::JoinHandle<()>,
}

impl ClientHandle {
    pub async fn shutdown(self) {
        let _ = self.cancel_tx.send(true);
        let _ = self.join.await;
    }
}

// ---------------------------------------------------------------------------
// Dispatcher lifetime
// ---------------------------------------------------------------------------

/// The dispatcher task plus the carrier it writes to.
///
/// Dropping the guard (the session loop unwound: cancel, socket error, peer
/// left) closes the relay half of the carrier at once. Whether the task
/// itself is aborted depends on what is left for it to write to: a live
/// DataChannel outlives the signaling socket by design (DTLS does not need
/// the rendezvous once ICE is done), so a peer that still holds one keeps
/// its dispatcher, and only a relay-only peer loses it. Without that check a
/// relay-only dispatcher would sit forever forwarding events into a closed
/// queue, one warning per frame.
struct DispatcherGuard {
    carrier: Arc<DataCarrier>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl DispatcherGuard {
    fn new(carrier: Arc<DataCarrier>, task: tokio::task::JoinHandle<()>) -> Self {
        Self {
            carrier,
            task: Some(task),
        }
    }

    /// Stop the task unconditionally (the peer is gone for good).
    fn abort(mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl Drop for DispatcherGuard {
    fn drop(&mut self) {
        self.carrier.set_relay_open(false);
        let Some(task) = self.task.take() else { return };
        let carrier = Arc::clone(&self.carrier);
        tokio::spawn(async move {
            if !carrier.is_open().await {
                task.abort();
            }
        });
    }
}

/// Everything the session loop keeps per authenticated mobile peer. Bundled
/// so the `select!` arms and `handle_relay` share one name for one thing.
#[derive(Default)]
struct PeerState {
    peer_session: Option<Arc<PeerSession>>,
    peer_ice_rx: Option<mpsc::Receiver<RTCIceCandidateInit>>,
    peer_state_rx: Option<mpsc::Receiver<RTCPeerConnectionState>>,
    dispatcher: Option<DispatcherGuard>,
    /// Present once the peer announced `relay: true` in its `hello`. The
    /// carrier is shared with the dispatcher; the two channels are this
    /// task's ends of the relay path (frames out to be sealed, decrypted
    /// bytes in to the dispatcher's reassembler).
    carrier: Option<Arc<DataCarrier>>,
    relay_mux: Option<Arc<RelayMuxHub>>,
    relay_out_rx: Option<mpsc::Receiver<RelayFrame>>,
    relay_data_tx: Option<mpsc::Sender<Vec<u8>>>,
    pending_relay_data: Option<Vec<u8>>,
    paused_until: Arc<AtomicU64>,
    pending_remote_ice: PendingRemoteIce,
}

impl PeerState {
    fn receive_data(&mut self, frame: Vec<u8>) -> Result<(), SessionError> {
        let Some(tx) = self.relay_data_tx.as_ref() else {
            return Ok(());
        };
        match tx.try_send(frame) {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Full(bytes)) => {
                self.pending_relay_data = Some(bytes);
                Ok(())
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                Err(SessionError::Protocol("relay dispatcher closed".into()))
            }
        }
    }

    fn handle_refusal(
        &mut self,
        code: String,
        message: &str,
        raw: &str,
    ) -> Result<(), SessionError> {
        let details = serde_json::from_str::<Value>(raw).unwrap_or_default();
        let retry_after = details["retryAfterMs"].as_u64();
        let scope = details["scope"].as_str();
        if code == cognia_signaling_core::limits::RELAY_QUOTA_EXCEEDED_CODE
            && matches!(scope, None | Some("room"))
            && matches!(details["lane"].as_str(), None | Some("data"))
        {
            let retry = retry_after
                .or_else(|| {
                    cognia_signaling_core::limits::parse_relay_quota_retry_after_ms(message)
                })
                .unwrap_or(RELAY_QUOTA_DEFAULT_PAUSE_MS);
            self.pause_data(retry);
            return Ok(());
        }
        if code == "session_replaced"
            || scope == Some("connection")
            || (scope.is_none() && matches!(code.as_str(), "rate_limited" | "auth_failed"))
        {
            return Err(SessionError::Refused { code, retry_after });
        }
        log::warn!("signaling::client: server rejected a frame: {code}");
        Ok(())
    }

    fn pause_data(&mut self, retry_after: u64) {
        self.paused_until.store(
            (now_ms() as u64).saturating_add(retry_after),
            Ordering::Release,
        );
        if let Some(carrier) = &self.carrier {
            carrier.pause_relay_data_for(retry_after);
        }
        if let Some(mux) = &self.relay_mux {
            mux.close_all();
        }
        if let Some(rx) = &mut self.relay_out_rx {
            for _ in 0..rx.len() {
                let _ = rx.try_recv();
            }
        }
    }

    fn relay_active(&self) -> bool {
        self.carrier.as_ref().is_some_and(|c| c.relay_open())
    }

    /// Drop the WebRTC half only. In relay mode the dispatcher lives on and
    /// the carrier falls back to the data lane; without a relay this is a
    /// full teardown.
    async fn drop_peer(&mut self, device_id: &str) {
        self.peer_ice_rx = None;
        self.peer_state_rx = None;
        self.pending_remote_ice.clear();
        if let Some(carrier) = self.carrier.as_ref().filter(|c| c.relay_open()) {
            carrier.detach_peer().await;
            if let Some(peer) = self.peer_session.take() {
                peer.close().await;
            }
            log::info!(
                "signaling::client[{device_id}]: DataChannel gone, continuing over the relay"
            );
        } else {
            self.teardown_all(device_id).await;
        }
    }

    /// The peer is gone: stop the dispatcher, close the peer, forget the
    /// relay path, and release every per-device lease that assumed presence.
    async fn teardown_all(&mut self, device_id: &str) {
        // Every WebRTC stream of this peer is ending; a LAN socket the device
        // still holds keeps its leases (see `release_device_authority_if_disconnected`).
        crate::ws::release_device_authority_if_disconnected(device_id, |stream| {
            stream.transport == "rtc"
        });
        self.peer_ice_rx = None;
        self.peer_state_rx = None;
        self.pending_remote_ice.clear();
        if let Some(carrier) = self.carrier.take() {
            carrier.set_relay_open(false);
            carrier.detach_peer().await;
        }
        if let Some(mux) = self.relay_mux.take() {
            mux.close_all();
        }
        self.relay_out_rx = None;
        self.relay_data_tx = None;
        self.pending_relay_data = None;
        if let Some(guard) = self.dispatcher.take() {
            guard.abort();
        }
        if let Some(peer) = self.peer_session.take() {
            peer.close().await;
        }
    }
}

async fn flush_pending_data(
    pending: &mut Option<Vec<u8>>,
    tx: Option<&mpsc::Sender<Vec<u8>>>,
) -> Result<(), SessionError> {
    let tx = tx.ok_or_else(|| SessionError::Protocol("missing relay dispatcher".into()))?;
    let slot = tx
        .reserve()
        .await
        .map_err(|_| SessionError::Protocol("relay dispatcher closed".into()))?;
    if let Some(frame) = pending.take() {
        slot.send(frame);
    }
    Ok(())
}

/// Decrypted body of a `data` envelope: one physical frame for the
/// DataChannel reassembler, carried as text or base64 binary.
#[derive(Debug, serde::Deserialize)]
struct DataBody {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    b64: Option<String>,
    #[serde(default)]
    mux: Option<RelayMuxFrame>,
}

impl DataBody {
    fn into_bytes(self) -> Result<Vec<u8>, SessionError> {
        if let Some(text) = self.text {
            return Ok(text.into_bytes());
        }
        if let Some(b64) = self.b64 {
            return URL_SAFE_NO_PAD
                .decode(b64.as_bytes())
                .map_err(|e| SessionError::Protocol(format!("data envelope base64: {e}")));
        }
        Err(SessionError::Protocol(
            "data envelope carried neither text nor b64".into(),
        ))
    }
}

// The pinned protocol ignores extension fields. Read the capability only
// on subscription so old relays keep receiving encrypted JSON envelopes.
fn relay_binary_advertised(subscription: &str) -> bool {
    serde_json::from_str::<Value>(subscription)
        .is_ok_and(|frame| frame["capabilities"]["relayBinaryData"] == true)
}

fn relay_frame_body(frame: RelayFrame) -> Value {
    match frame {
        RelayFrame::Text(bytes) | RelayFrame::SensitiveText(bytes) => {
            json!({ "text": String::from_utf8_lossy(&bytes) })
        }
        RelayFrame::Binary(bytes) => json!({ "b64": URL_SAFE_NO_PAD.encode(bytes) }),
        RelayFrame::Mux(mut mux) => {
            mux.ensure_json_b64();
            json!({ "mux": mux })
        }
    }
}

/// Whether a peer's `hello` opted into the relay data lane.
fn hello_wants_relay(body: &Value) -> bool {
    body.get("relay").and_then(Value::as_bool).unwrap_or(false)
}


// ---------------------------------------------------------------------------
// Reconnect loop
// ---------------------------------------------------------------------------

/// Whether the relay answered and refused, as opposed to being unreachable.
///
/// `tokio-tungstenite` renders a rejected upgrade as `HTTP error: <status>`, so
/// the status is the only thing to go on. 4xx means the endpoint exists and has
/// decided against us — a wrong path, a relay that is not a relay, a revoked
/// device — none of which a faster retry fixes. 5xx and transport errors stay on
/// the normal schedule because those genuinely do clear on their own.
fn is_permanent_rejection(message: &str) -> bool {
    let Some(rest) = message.split("HTTP error: ").nth(1) else {
        return false;
    };
    rest.split_whitespace()
        .next()
        .and_then(|code| code.parse::<u16>().ok())
        .is_some_and(|status| (400..500).contains(&status))
}

/// Delay before reconnect attempt `attempt`, in milliseconds.
///
/// **Equal jitter**, not full jitter. The previous implementation computed
/// `random(1, base)`, which spreads a herd but leaves the *minimum* delay at one
/// millisecond no matter how many times the connection has failed — so against a
/// relay that always refuses, roughly one attempt in thirty fired within a
/// second and the loop never actually calmed down. Halving the base and
/// jittering the other half keeps the anti-herd spread while making the floor
/// grow with the attempt count, which is the property a retry schedule is for.
///
/// `random_unit` is the caller's raw entropy, taken as a parameter so the
/// schedule is a pure function and can be pinned by tests.
fn reconnect_delay_ms(attempt: usize, rejected: bool, random_unit: u64) -> u64 {
    let base = if rejected {
        REJECTED_BACKOFF_MS
    } else {
        BACKOFF_MS[attempt.min(BACKOFF_MS.len() - 1)]
    };
    let half = base / 2;
    half + (random_unit % half.max(1))
}

/// How one failed session should be surfaced.
///
/// Split out of the reconnect loop so the log level is a pure function of
/// (was this a refusal, how long did the socket live) and can be pinned by a
/// test instead of being read out of a running task's output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionFailure {
    /// The socket stayed up past [`HEALTHY_RESET_AFTER`] and then broke.
    ///
    /// This is the expected cost of a WAN long-connection, not a fault: the
    /// relay sits behind an edge that resets sockets periodically, and the
    /// client is back within seconds. With one socket per paired device that
    /// reset rate is multiplied by the device count, so warning on each one
    /// buries every real failure. The loop counts them and speaks up only
    /// once per [`REPEAT_LOG_EVERY`] of them.
    ///
    /// The counter is cleared by a clean close or by any [`Self::CannotConnect`],
    /// and by nothing else: a session that reconnects and stays up for hours
    /// still ends in this arm when it finally breaks. So the tally spans the
    /// whole run since the last connect failure, and the log line says that
    /// rather than calling drops an hour apart consecutive.
    DroppedAfterHealthy,
    /// The attempt never reached a healthy session: an ongoing failure that
    /// keeps the device offline, and worth the existing loud-then-quiet
    /// treatment. A refusal (4xx) always lands here — a relay that answers
    /// "no" is a configuration problem no amount of uptime excuses.
    CannotConnect,
}

fn classify_failure(rejected: bool, session_lifetime: Duration) -> SessionFailure {
    if !rejected && session_lifetime >= HEALTHY_RESET_AFTER {
        SessionFailure::DroppedAfterHealthy
    } else {
        SessionFailure::CannotConnect
    }
}

async fn run_with_reconnect(
    config: ClientConfig,
    state: SharedState,
    mut cancel_rx: watch::Receiver<bool>,
) {
    if validate_room_descriptor(&config.room_descriptor, now_ms()).is_err()
        || config.room_descriptor.room_id != config.rendezvous_id
    {
        log::error!(
            "signaling::client[{}]: invalid signaling room descriptor",
            config.device_id
        );
        config
            .tier_writer
            .set_with_error(DeviceTier::Failed, "invalid signaling room descriptor");
        return;
    }

    let mut attempt = 0usize;
    // The last failure text, so an unchanged one can be logged quietly. See
    // REPEAT_LOG_EVERY.
    let mut last_error: Option<String> = None;
    let mut repeats = 0usize;
    // [`SessionFailure::DroppedAfterHealthy`] events since the last connect
    // failure or clean close. Not a consecutive-failure count: healthy sessions
    // in between do not clear it, because a session only leaves this loop
    // through the error arm when it breaks.
    let mut healthy_drops = 0usize;
    // The endpoint is announced once per task, not once per attempt: the URL
    // never changes within a task's life, so re-stating it at `info` on every
    // reconnect is pure repetition across every paired device at once.
    let mut announced_endpoint = false;
    loop {
        if *cancel_rx.borrow() {
            return;
        }
        let label = format!(
            "device {} (room {})",
            config.device_id, config.rendezvous_id
        );
        if !announced_endpoint {
            log::info!(
                "signaling::client[{label}]: connecting to {}",
                config.signaling_url
            );
            announced_endpoint = true;
        } else {
            log::debug!(
                "signaling::client[{label}]: reconnecting to {} (attempt {attempt})",
                config.signaling_url
            );
        }
        // Each attempt begins from `Offline` — the moment the WSS connection
        // is `subscribed` we'll bump to `Awaiting`.
        config.tier_writer.set(DeviceTier::Offline);
        let session_started = Instant::now();
        let mut rejected = false;
        let mut retry_after_ms = 0;
        let outcome = run_one_session(&config, state.clone(), cancel_rx.clone()).await;
        if config
            .pairing
            .as_ref()
            .is_some_and(|room| room.is_redeemed())
        {
            if let Err(error) = &outcome {
                log::warn!("signaling::client: final pairing write failed: {error}");
            }
            if let Some(hub) = super::installed_hub() {
                hub.close_pairing_room(&config.rendezvous_id);
            }
            return;
        }
        match outcome {
            Ok(()) => {
                log::info!("signaling::client[{label}]: session ended cleanly");
                attempt = 0;
                last_error = None;
                repeats = 0;
                healthy_drops = 0;
                // Clean shutdown — drop back to Offline pending next connect.
                config.tier_writer.set(DeviceTier::Offline);
            }
            Err(SessionError::Cancelled) => {
                log::info!("signaling::client[{label}]: cancelled");
                // The hub will remove the tier entry in `cancel_one`; no
                // need to push a final state here.
                return;
            }
            Err(e) => {
                let text = e.to_string();
                match &e {
                    SessionError::Refused { code, .. } if code == "session_replaced" => {
                        config.tier_writer.set_with_error(DeviceTier::Failed, text);
                        return;
                    }
                    SessionError::Refused { code, retry_after } => {
                        rejected = code == "auth_failed";
                        retry_after_ms = retry_after.unwrap_or(0);
                    }
                    _ => rejected = is_permanent_rejection(&text),
                }
                match classify_failure(rejected, session_started.elapsed()) {
                    SessionFailure::DroppedAfterHealthy => {
                        healthy_drops = healthy_drops.saturating_add(1);
                        // An established socket that broke is not evidence of a
                        // *repeating* fault, so clear the consecutive-failure
                        // state: if the redial then fails, that failure is the
                        // first of its own cycle and gets reported loudly.
                        repeats = 0;
                        last_error = None;
                        if healthy_drops.is_multiple_of(REPEAT_LOG_EVERY) {
                            log::warn!(
                                "signaling::client[{label}]: lost an established signaling \
                                 socket {healthy_drops} times since the last connect failure, \
                                 most recently: {text}"
                            );
                        } else {
                            log::debug!(
                                "signaling::client[{label}]: signaling socket dropped, \
                                 reconnecting: {text}"
                            );
                        }
                    }
                    SessionFailure::CannotConnect => {
                        healthy_drops = 0;
                        if last_error.as_deref() == Some(text.as_str()) {
                            repeats = repeats.saturating_add(1);
                        } else {
                            repeats = 0;
                        }
                        if repeats.is_multiple_of(REPEAT_LOG_EVERY) {
                            if rejected {
                                log::warn!(
                                    "signaling::client[{label}]: relay refused the connection \
                                     ({text}); check the signaling URL, or turn the WebRTC tier \
                                     off in Settings → Companion if this Host does not need WAN \
                                     fallback"
                                );
                            } else {
                                log::warn!("signaling::client[{label}]: session error: {text}");
                            }
                        } else {
                            log::debug!("signaling::client[{label}]: session error: {text}");
                        }
                        last_error = Some(text.clone());
                    }
                }
                config.tier_writer.set_with_error(DeviceTier::Failed, text);
                if session_started.elapsed() >= HEALTHY_RESET_AFTER {
                    attempt = 0;
                }
                attempt = attempt.saturating_add(1);
            }
        }
        let delay = Duration::from_millis(
            reconnect_delay_ms(attempt, rejected, rand::random::<u64>()).max(retry_after_ms),
        );
        tokio::select! {
            biased;
            // Same primitive for the same reason: `changed()` answers a dropped
            // sender with `Err` at once, which would skip the backoff entirely
            // and turn a hub that is gone into an undelayed reconnect loop
            // against the relay.
            () = wait_for_cancel(&mut cancel_rx) => return,
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

#[derive(Debug)]
enum SessionError {
    Cancelled,
    Refused {
        code: String,
        retry_after: Option<u64>,
    },
    Websocket(String),
    Protocol(String),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => write!(f, "cancelled"),
            Self::Refused { code, .. } => write!(f, "signaling refused: {code}"),
            Self::Websocket(e) => write!(f, "websocket: {e}"),
            Self::Protocol(e) => write!(f, "protocol: {e}"),
        }
    }
}

struct PeerCrypto {
    relay_binary_data: bool,
    pairing_chunks: super::datachannel_framing::ChunkReassembler,
    proof: SubscribeProof,
    inbound_key: [u8; 32],
    outbound_key: [u8; 32],
    inbound_data: BinaryDataDirectionMaterial,
    outbound_data: BinaryDataDirectionMaterial,
    own_data_tag: u64,
    peer_data_tag: u64,
}

struct SessionCrypto {
    relay_binary_supported: bool,
    identity: SignalingIdentity,
    ephemeral: EphemeralKey,
    own_proof: SubscribeProof,
    peer: Option<PeerCrypto>,
    seen_peer_sessions: std::collections::HashSet<(String, String)>,
    replay: StrictReplayWindow,
    data_replay: BinaryDataReplayWindow,
    next_data_seq: u64,
}

impl SessionCrypto {
    fn accept_peer(
        &mut self,
        descriptor: &RoomDescriptor,
        snapshot: &PeerSnapshot,
    ) -> Result<(), SessionError> {
        if snapshot.proof.role != PeerRole::Mobile {
            return Err(SessionError::Protocol(
                "signaling snapshot carried the wrong peer role".into(),
            ));
        }
        verify_peer_session_proof(descriptor, &snapshot.proof, now_ms())
        .map_err(|error| SessionError::Protocol(format!("peer proof: {error}")))?;
        let key = (snapshot.proof.session_id.clone(), snapshot.proof.epoch.clone());
        if self.seen_peer_sessions.contains(&key) {
            if self.peer.as_ref().is_some_and(|cur| {
                cur.proof.session_id == snapshot.proof.session_id
                    && cur.proof.epoch == snapshot.proof.epoch
                    && cur.proof.ecdh_public_key == snapshot.proof.ecdh_public_key
            }) {
                // Idempotent duplicate for currently active session: preserve replay windows.
                return Ok(());
            }
            return Err(SessionError::Protocol(
                "replayed retired peer session proof".into(),
            ));
        }
        let inbound_key = self
            .ephemeral
            .derive_direction_key(
                &snapshot.proof.ecdh_public_key,
                &descriptor.room_id,
                PeerRole::Mobile,
                &snapshot.proof.epoch,
            )
            .map_err(envelope_err)?;
        let outbound_key = self
            .ephemeral
            .derive_direction_key(
                &snapshot.proof.ecdh_public_key,
                &descriptor.room_id,
                PeerRole::Desktop,
                &self.own_proof.epoch,
            )
            .map_err(envelope_err)?;
        let inbound_data = derive_binary_data_direction_material(
            &self.ephemeral,
            &snapshot.proof.ecdh_public_key,
            &descriptor.room_id,
            PeerRole::Mobile,
            &snapshot.proof.epoch,
        )
        .map_err(envelope_err)?;
        let outbound_data = derive_binary_data_direction_material(
            &self.ephemeral,
            &snapshot.proof.ecdh_public_key,
            &descriptor.room_id,
            PeerRole::Desktop,
            &self.own_proof.epoch,
        )
        .map_err(envelope_err)?;
        let own_data_tag = compute_session_epoch_tag(&self.own_proof.session_id, &self.own_proof.epoch);
        let peer_data_tag = compute_session_epoch_tag(&snapshot.proof.session_id, &snapshot.proof.epoch);
        self.seen_peer_sessions.insert(key);
        self.peer = Some(PeerCrypto {
            relay_binary_data: false,
            pairing_chunks: Default::default(),
            proof: snapshot.proof.clone(),
            inbound_key,
            outbound_key,
            inbound_data,
            outbound_data,
            own_data_tag,
            peer_data_tag,
        });
        self.replay = StrictReplayWindow::default();
        self.data_replay.reset();
        // NEVER reset `next_data_seq` here: our local ephemeral key & own_proof.epoch
        // stay constant for the lifetime of this WebSocket, so keeping `next_data_seq`
        // strictly monotonic prevents AES-256-GCM nonce reuse across PeerJoined replays.
        Ok(())
    }

    fn negotiate_binary(&mut self, hello: &Value) -> bool {
        let enabled = self.relay_binary_supported && hello["relayBinaryData"] == true;
        if let Some(peer) = &mut self.peer {
            peer.relay_binary_data = enabled;
        }
        enabled
    }

    async fn send_data(
        &mut self,
        out_tx: &mpsc::Sender<SocketWrite>,
        room_id: &str,
        next_seq: &mut u64,
        frame: RelayFrame,
    ) -> Result<(), SessionError> {
        let peer = self
            .peer
            .as_ref()
            .ok_or_else(|| SessionError::Protocol("mobile peer is not authenticated".into()))?;
        if !peer.relay_binary_data {
            let body = relay_frame_body(frame);
            let send = |body: &Value, seq: u64| {
                self.build_outbound(room_id, seq, EnvelopeKind::Data, body)
            };
            if let Some(text) = body["text"].as_str() {
                use super::datachannel_framing::{encode_chunked_message, MAX_FRAME_BYTES};
                if serde_json::to_vec(&body)
                    .map_err(|e| SessionError::Protocol(e.to_string()))?
                    .len()
                    > MAX_FRAME_BYTES
                {
                    let id = uuid::Uuid::new_v4().to_string();
                    for chunk in encode_chunked_message(text.as_bytes(), &id)
                        .map_err(|e| SessionError::Protocol(e.to_string()))?
                    {
                        let env = send(&relay_frame_body(RelayFrame::Text(chunk)), *next_seq)?;
                        *next_seq += 1;
                        push_relay(out_tx, room_id, &env, RelayLane::Data).await?;
                    }
                    return Ok(());
                }
            }
            let env = send(&body, *next_seq)?;
            *next_seq += 1;
            return push_relay(out_tx, room_id, &env, RelayLane::Data).await;
        }
        let (kind, payload, allow_compression) = match frame {
            RelayFrame::Text(bytes) => {
                let allow = !is_sensitive_json_payload(&bytes);
                (BinaryDataKind::Text, bytes, allow)
            }
            RelayFrame::SensitiveText(bytes) => (BinaryDataKind::Text, bytes, false),
            RelayFrame::Binary(bytes) => (BinaryDataKind::Binary, bytes, false),
            RelayFrame::Mux(mux) => (
                BinaryDataKind::Mux,
                encode_binary_mux_frame(&mux).map_err(envelope_err)?,
                false,
            ),
        };
        let seq = self.next_data_seq;
        let wire = encrypt_binary_data_frame(
            room_id,
            PeerRole::Desktop,
            &self.own_proof.session_id,
            &self.own_proof.epoch,
            peer.own_data_tag,
            seq,
            kind,
            &payload,
            &peer.outbound_data,
            allow_compression,
        )
        .map_err(envelope_err)?;
        self.next_data_seq = self.next_data_seq.saturating_add(1);
        enqueue_socket_write(out_tx, Message::Binary(wire.into()), Some(RelayLane::Data)).await
    }

    fn build_outbound(
        &self,
        room_id: &str,
        seq: u64,
        kind: EnvelopeKind,
        body: &Value,
    ) -> Result<SignalingEnvelope, SessionError> {
        let peer = self
            .peer
            .as_ref()
            .ok_or_else(|| SessionError::Protocol("mobile peer is not authenticated".into()))?;
        build_envelope(
            room_id,
            PeerRole::Desktop,
            &self.own_proof.session_id,
            &self.own_proof.epoch,
            seq,
            now_ms(),
            kind,
            body,
            &self.identity,
            &peer.outbound_key,
        )
        .map_err(envelope_err)
    }
}

// Wire frames are the single source of truth in `cognia-signaling-core` (also
// used by the signaling server + its Cloudflare Worker), imported above so the
// desktop peer can never drift from the server's frame schema. `ClientFrame`
// is serialize-only here (we send Subscribe/Relay/Ping); `ServerFrame` is
// deserialize-only. The desktop ignores `Subscribed.peers` and the informational
// `rendezvous_id` on each frame — it already knows its room.

// ---------------------------------------------------------------------------
// Single-connection session
// ---------------------------------------------------------------------------

/// Await `fut`, unwinding with [`SessionError::Cancelled`] the moment the hub
/// asks this client to stop.
///
/// The handshake — dial, read the challenge, send `Subscribe` — runs *before*
/// the session's `select!` loop, which used to be the only place the cancel
/// flag was ever observed. That left a cancelled client blind for up to 13 s
/// (8 s connect + 5 s challenge), and [`SignalingHub::configure`] cancels and
/// re-spawns every device in the same breath: the old socket could finish
/// subscribing *after* its replacement, take the room's desktop role back, and
/// get the new socket closed with `session_replaced` — costing the replacement
/// another full reconnect for nothing.
///
/// [`wait_for_cancel`] also inspects the *current* value, so a flag that was
/// already set before this call short-circuits before the socket is dialed at
/// all, and a channel whose sender is gone unwinds the same way.
async fn cancellable<T>(
    cancel_rx: &mut watch::Receiver<bool>,
    fut: impl std::future::Future<Output = T>,
) -> Result<T, SessionError> {
    tokio::pin!(fut);
    tokio::select! {
        biased;
        () = wait_for_cancel(cancel_rx) => Err(SessionError::Cancelled),
        out = &mut fut => Ok(out),
    }
}

/// Resolve once this client must stop: the hub raised the cancel flag, or the
/// hub itself is gone.
///
/// [`watch::Receiver::changed`] is the wrong primitive for a cancel arm. Once
/// the sender is dropped it returns `Err(RecvError)` immediately, and on every
/// later poll. An arm that unwinds only on a raised flag therefore re-arms
/// forever, and as the first arm under `biased;` the enclosing `select!` stops
/// yielding at all: a 100% CPU spin where an unwind was intended.
///
/// A dropped sender is reachable, not hypothetical. The sender lives on the
/// [`ClientHandle`], whose contract is "drop the handle to keep the task
/// running", and `SignalingHub::cancel_one` defers the send to a *spawned*
/// task, so a runtime that shuts down before that task is polled drops the
/// sender with nothing ever sent.
///
/// `wait_for` covers both: it resolves when the predicate holds *and* when the
/// channel closes, and it inspects the current value before waiting, so a flag
/// raised before the first poll short-circuits. Its `Ref` borrows the channel's
/// lock, so this returns `()` instead and no caller can hold that guard across
/// an `.await`.
async fn wait_for_cancel(cancel_rx: &mut watch::Receiver<bool>) {
    let _ = cancel_rx.wait_for(|cancelled| *cancelled).await;
}

async fn run_one_session(
    config: &ClientConfig,
    state: SharedState,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<(), SessionError> {
    // Append the room id as `?rid=` so the Cloudflare Worker can route the
    // upgrade to the per-room Durable Object before the socket is accepted.
    // The axum server ignores the query param (backward compatible).
    let connect_url = append_rid(&config.signaling_url, &config.rendezvous_id);
    let request = connect_url
        .as_str()
        .into_client_request()
        .map_err(|e| SessionError::Websocket(format!("invalid URL: {e}")))?;
    let (mut ws_stream, _resp) = cancellable(
        &mut cancel_rx,
        tokio::time::timeout(Duration::from_secs(8), connect_async(request)),
    )
    .await?
    .map_err(|_| SessionError::Websocket("signaling connect timed out".into()))?
    .map_err(|e| SessionError::Websocket(e.to_string()))?;
    let challenge_frame = cancellable(
        &mut cancel_rx,
        tokio::time::timeout(Duration::from_secs(5), ws_stream.next()),
    )
    .await?
    .map_err(|_| SessionError::Protocol("signaling challenge timed out".into()))?
    .ok_or_else(|| SessionError::Websocket("stream ended before challenge".into()))?
    .map_err(|error| SessionError::Websocket(error.to_string()))?;
    let challenge = match challenge_frame {
        Message::Text(text) => match serde_json::from_str::<ServerFrame>(&text)
            .map_err(|error| SessionError::Protocol(format!("bad challenge frame: {error}")))?
        {
            ServerFrame::Challenge {
                challenge,
                expires_at,
                ..
            } if expires_at >= now_ms() => challenge,
            _ => {
                return Err(SessionError::Protocol(
                    "expected a live signaling challenge".into(),
                ))
            }
        },
        _ => {
            return Err(SessionError::Protocol(
                "expected a text signaling challenge".into(),
            ))
        }
    };
    let private_bytes = URL_SAFE_NO_PAD
        .decode(config.signing_private_key.as_bytes())
        .map_err(|error| SessionError::Protocol(format!("signing key base64: {error}")))?;
    let identity = SignalingIdentity::from_private_bytes(&private_bytes).map_err(envelope_err)?;
    if identity.public_key_base64() != config.room_descriptor.desktop_signing_key {
        return Err(SessionError::Protocol(
            "desktop signing key does not match the room descriptor".into(),
        ));
    }
    let ephemeral = EphemeralKey::generate();
    let own_proof = build_subscribe_proof(
        &config.room_descriptor,
        PeerRole::Desktop,
        fresh_id(),
        fresh_id(),
        now_ms(),
        challenge,
        &ephemeral,
        &identity,
    );
    let subscribe = ClientFrame::Subscribe {
        descriptor: Box::new(config.room_descriptor.clone()),
        proof: Box::new(own_proof.clone()),
    };
    cancellable(
        &mut cancel_rx,
        ws_stream.send(Message::Text(
            serde_json::to_string(&subscribe)
                .expect("serialize subscribe")
                .into(),
        )),
    )
    .await?
    .map_err(|e| SessionError::Websocket(e.to_string()))?;
    let (write, mut read) = ws_stream.split();
    let mut crypto = SessionCrypto {
        relay_binary_supported: false,
        identity,
        ephemeral,
        own_proof,
        peer: None,
        seen_peer_sessions: std::collections::HashSet::new(),
        replay: StrictReplayWindow::default(),
        data_replay: BinaryDataReplayWindow::default(),
        next_data_seq: 1,
    };

    // A separate bounded writer owns the sink. The session must never await
    // capacity on a queue that only its own select loop can drain. JoinSet
    // aborts the writer on every return/cancellation path, including errors.
    let (out_tx, out_rx) = mpsc::channel::<SocketWrite>(64);
    let mut writer = tokio::task::JoinSet::new();

    // Per-peer state: recreated each time a fresh PeerSession is built
    // (i.e., each new offer) and, in relay mode, from the peer's `hello`.
    let mut ps = PeerState::default();
    writer.spawn(run_socket_writer(
        write,
        out_rx,
        Arc::clone(&ps.paused_until),
    ));

    // Outbound envelope sequence counter (sender = "desktop").
    let mut next_seq: u64 = 1;
    let mut keepalive = tokio::time::interval(Duration::from_secs(20));
    keepalive.tick().await; // skip the immediate first tick
    let mut subscribe_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(5));
    let mut pong_deadline: Option<tokio::time::Instant> = None;
    // Pace candidates before assigning the shared envelope sequence. Leave
    // room for subscribe, hello, the answer and an application heartbeat.
    let mut ice_due = tokio::time::Instant::now();
    let ice_spacing = Duration::from_secs(1) / (SIGNAL_RATE_REFILL_PER_SEC - 1);
    let ice_burst = ice_spacing * (SIGNAL_RATE_CAPACITY - 4);

    // Cancellation must also interrupt an await inside a selected branch
    // (for example a saturated socket writer), not only the next loop poll.
    let mut urgent_cancel = cancel_rx.clone();
    let outcome = cancellable(&mut urgent_cancel, async {
    loop {
        if config.pairing.as_ref().is_some_and(|room| room.is_redeemed()) {
            return Ok(());
        }
        // Helpers for `select!` — extract receivers that may be `None` and
        // gate the branch on `Option::is_some()` via `if let`.
        let ice_branch = ps.peer_ice_rx.as_mut();
        let state_branch = ps.peer_state_rx.as_mut();
        let relay_branch = ps.relay_out_rx.as_mut();
        let backpressured = ps.pending_relay_data.is_some();

        // Fair selection keeps a continuously ready media producer from
        // starving socket reads, keepalives, peer changes or cancellation.
        tokio::select! {
            () = wait_for_cancel(&mut cancel_rx) => {
                ps.teardown_all(&config.device_id).await;
                return Err(SessionError::Cancelled);
            }

            outcome = writer.join_next() => {
                return match outcome {
                    Some(Ok(Err(error))) => Err(error),
                    Some(Err(error)) => Err(SessionError::Websocket(error.to_string())),
                    _ => Err(SessionError::Websocket("outbound writer closed".into())),
                };
            }

            // ADR-0170: a frame the dispatcher could not put on a DataChannel.
            // Seal it into a `data` envelope on the relay's data lane.
            Some(frame) = next_relay_frame(relay_branch, &out_tx) => {
                if ps.carrier.as_ref().is_some_and(|carrier| carrier.relay_data_usable()) {
                    crypto.send_data(&out_tx, &config.rendezvous_id, &mut next_seq, frame).await?;
                }
            }

            _ = keepalive.tick() => {
                let frame = serde_json::to_string(&ClientFrame::Ping)
                    .expect("serialize ping");
                enqueue_socket_write(&out_tx, Message::Text(frame.into()), Some(RelayLane::Signal)).await?;
                pong_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(10));
            }

            _ = async {
                match subscribe_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => {
                return Err(SessionError::Protocol("signaling subscribe timed out".into()));
            }

            _ = async {
                match pong_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => {
                return Err(SessionError::Websocket("signaling pong timed out".into()));
            }

            Some(candidate) = async {
                let next = ice_due + ice_spacing;
                if next > tokio::time::Instant::now() + ice_burst {
                    tokio::time::sleep_until(next - ice_burst).await;
                }
                match ice_branch {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                ice_due = ice_due.max(tokio::time::Instant::now()) + ice_spacing;
                // Forward our ICE candidate to the mobile peer as a signed
                // rtc:ice envelope.
                let body = json!({ "candidate": candidate });
                let env = crypto.build_outbound(
                    &config.rendezvous_id,
                    next_seq,
                    EnvelopeKind::RtcIce,
                    &body,
                )?;
                next_seq += 1;
                push_relay(&out_tx, &config.rendezvous_id, &env, RelayLane::Signal).await?;
            }

            Some(s) = async {
                match state_branch {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match s {
                    RTCPeerConnectionState::Connected => {
                        config.tier_writer.set(DeviceTier::Connected);
                    }
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                        log::info!(
                            "signaling::client[{}]: peer state {s:?} — tearing down",
                            config.device_id
                        );
                        let relayed = ps.relay_active();
                        ps.drop_peer(&config.device_id).await;
                        // Mobile peer dropped; we're still subscribed and
                        // either serving it over the relay or awaiting a
                        // fresh offer.
                        config.tier_writer.set(if relayed {
                            DeviceTier::Relayed
                        } else {
                            DeviceTier::Awaiting
                        });
                    }
                    _ => {
                        // `New`/`Connecting`/`Disconnected` — keep the
                        // current tier; the next definitive transition will
                        // overwrite it.
                    }
                }
            }

            // A full dispatcher may itself be blocked on relay_out_rx. Keep
            // draining that queue while this single inbound frame waits.
            result = flush_pending_data(&mut ps.pending_relay_data, ps.relay_data_tx.as_ref()),
                if backpressured => result?,

            msg = read.next(), if !backpressured => {
                let Some(msg) = msg else {
                    return Err(SessionError::Websocket("stream ended".into()));
                };
                let msg = msg.map_err(|e| SessionError::Websocket(e.to_string()))?;
                match msg {
                    Message::Text(text) => {
                        let frame: ServerFrame = serde_json::from_str(&text).map_err(|e| {
                            SessionError::Protocol(format!("bad server frame: {e}"))
                        })?;
                        match frame {
                            ServerFrame::Challenge { .. } => {
                                return Err(SessionError::Protocol(
                                    "unexpected second signaling challenge".into(),
                                ));
                            }
                            ServerFrame::Subscribed { peers, .. } => {
                                crypto.relay_binary_supported = relay_binary_advertised(&text);
                                subscribe_deadline = None;
                                log::info!(
                                    "signaling::client[{}]: subscribed",
                                    config.device_id
                                );
                                if let Some(peer) =
                                    peers.iter().find(|peer| peer.proof.role == PeerRole::Mobile)
                                {
                                    crypto.accept_peer(&config.room_descriptor, peer)?;
                                    config.tier_writer.set(DeviceTier::Negotiating);
                                } else {
                                    // WSS is up and we're in the rendezvous —
                                    // sit at `Awaiting` until a mobile peer joins.
                                    config.tier_writer.set(DeviceTier::Awaiting);
                                }
                            }
                            ServerFrame::PeerJoined { peer, .. } => {
                                log::info!(
                                    "signaling::client[{}]: peer-joined role={}",
                                    config.device_id,
                                    peer.proof.role.as_str()
                                );
                                if peer.proof.role == PeerRole::Mobile {
                                    let replacing_live_session = crypto
                                        .peer
                                        .as_ref()
                                        .is_some_and(|current| {
                                            current.proof.session_id != peer.proof.session_id
                                        });
                                    if replacing_live_session {
                                        ps.teardown_all(&config.device_id).await;
                                    }
                                    crypto.accept_peer(&config.room_descriptor, &peer)?;
                                    config.tier_writer.set(DeviceTier::Negotiating);
                                }
                            }
                            ServerFrame::PeerLeft {
                                role,
                                session_id,
                                ..
                            } => {
                                if crypto.peer.as_ref().map(|peer| peer.proof.session_id.as_str())
                                    != Some(session_id.as_str())
                                {
                                    continue;
                                }
                                log::info!(
                                    "signaling::client[{}]: peer-left role={}",
                                    config.device_id,
                                    role.as_str()
                                );
                                crypto.peer = None;
                                crypto.replay = StrictReplayWindow::default();
                                // Mobile dropped — tear down our peer too.
                                ps.teardown_all(&config.device_id).await;
                                if role == PeerRole::Mobile {
                                    config.tier_writer.set(DeviceTier::Awaiting);
                                }
                            }
                            ServerFrame::Relay {
                                from_role,
                                from_session_id,
                                payload,
                                ..
                            } => {
                                handle_relay(
                                    from_role,
                                    &from_session_id,
                                    &payload,
                                    config,
                                    &state,
                                    &out_tx,
                                    &mut next_seq,
                                    &mut crypto,
                                    &mut ps,
                                )
                                .await?;
                            }
                            ServerFrame::Pong => {
                                pong_deadline = None;
                            }
                            ServerFrame::Error { code, message, .. } => {
                                if code == "session_replaced" {
                                    ps.teardown_all(&config.device_id).await;
                                }
                                ps.handle_refusal(code, &message, &text)?;
                            }
                        }
                    }
                    Message::Close(_) => {
                        return Err(SessionError::Websocket("server closed".into()));
                    }
                    Message::Ping(buf) => {
                        enqueue_socket_write(&out_tx, Message::Pong(buf), None).await?;
                    }
                    Message::Binary(raw) => {
                        if is_binary_data_frame(&raw) {
                            if let Some(peer) = crypto.peer.as_ref() {
                                match decrypt_binary_data_frame(
                                    &raw,
                                    &config.rendezvous_id,
                                    PeerRole::Mobile,
                                    &peer.proof.session_id,
                                    &peer.proof.epoch,
                                    peer.peer_data_tag,
                                    &peer.inbound_data,
                                ) {
                                    Ok(decoded) => {
                                        if crypto.data_replay.observe(decoded.seq).is_err() {
                                            log::warn!(
                                                "signaling::client[{}]: dropped replayed binary data frame",
                                                config.device_id
                                            );
                                            continue;
                                        }
                                        if let Some(room) = config.pairing.as_ref() {
                                            if decoded.kind == BinaryDataKind::Text {
                                                if let Ok(text) = String::from_utf8(decoded.payload) {
                                                    handle_pairing_envelope(
                                                        room,
                                                        EnvelopeKind::Data,
                                                        json!({ "text": text }),
                                                        config,
                                                        &state,
                                                        &out_tx,
                                                        &mut next_seq,
                                                        &mut crypto,
                                                    )
                                                    .await?;
                                                }
                                            }
                                            continue;
                                        }
                                        match decoded.kind {
                                            BinaryDataKind::Mux => {
                                                match decode_binary_mux_frame(&decoded.payload) {
                                                    Ok(mux_frame) => {
                                                        dispatch_inbound_relay_mux(
                                                            mux_frame, config, &state, &ps,
                                                        );
                                                    }
                                                    Err(error) => {
                                                        log::warn!(
                                                            "signaling::client[{}]: invalid binary mux payload: {error}",
                                                            config.device_id
                                                        );
                                                    }
                                                }
                                            }
                                            BinaryDataKind::Text | BinaryDataKind::Binary => {
                                                ps.receive_data(decoded.payload)?;
                                            }
                                        }
                                    }
                                    Err(error) => {
                                        log::debug!(
                                            "signaling::client[{}]: ignored binary data frame ({error})",
                                            config.device_id
                                        );
                                    }
                                }
                            }
                        }
                    }
                    Message::Pong(_) | Message::Frame(_) => {}
                }
            }
        }
    }
    }).await;
    match outcome {
        Ok(Ok(())) => finish_pairing_reply(out_tx, &mut writer).await,
        Ok(result) => result,
        Err(error) => {
            writer.abort_all();
            ps.teardown_all(&config.device_id).await;
            Err(error)
        }
    }
}

async fn finish_pairing_reply(
    sender: mpsc::Sender<SocketWrite>,
    writer: &mut tokio::task::JoinSet<Result<(), SessionError>>,
) -> Result<(), SessionError> {
    drop(sender);
    match writer.join_next().await {
        Some(Ok(result)) => result,
        Some(Err(error)) => Err(SessionError::Websocket(error.to_string())),
        None => Err(SessionError::Websocket("outbound writer closed".into())),
    }
}

/// FIFO is essential: signed signal/data envelopes share one replay sequence.
/// Pacing happens after enqueue, so decrypting inbound traffic and responding
/// to cancellation never waits for the full media transfer to drain.
struct SocketWrite {
    message: Message,
    lane: Option<RelayLane>,
    queued_at_ms: u64,
}

async fn next_relay_frame(
    relay: Option<&mut mpsc::Receiver<RelayFrame>>,
    writer: &mpsc::Sender<SocketWrite>,
) -> Option<RelayFrame> {
    let rx = relay?;
    // The session is the only producer. Wait inside select, before taking
    // a reply, for a JSON start + two chunks and one spare control slot.
    let _capacity = writer.reserve_many(4).await.ok()?;
    rx.recv().await
}

async fn enqueue_socket_write(
    sender: &mpsc::Sender<SocketWrite>,
    message: Message,
    lane: Option<RelayLane>,
) -> Result<(), SessionError> {
    if lane.is_some_and(|lane| message.len() > max_frame_bytes(lane)) {
        return Err(SessionError::Protocol(
            "outbound signaling frame too large".into(),
        ));
    }
    tokio::time::timeout(
        Duration::from_secs(10),
        sender.send(SocketWrite {
            message,
            lane,
            queued_at_ms: now_ms() as u64,
        }),
    )
    .await
    .map_err(|_| SessionError::Websocket("outbound queue stalled".into()))?
    .map_err(|_| SessionError::Websocket("outbound writer closed".into()))
}

struct WriterBudget {
    signal: TokenBucket,
    data: TokenBucket,
    bytes: f64,
    last_ms: f64,
}

impl WriterBudget {
    // Reserve 250 ms of burst capacity for frames that arrive at the relay
    // closer together than they left the writer. Keep the full refill rates.
    const BYTE_BURST: f64 = (DATA_BYTE_RATE_CAPACITY - DATA_BYTE_RATE_REFILL_PER_SEC / 4) as f64;

    fn new() -> Self {
        let mut signal = TokenBucket::new(SIGNAL_RATE_CAPACITY, SIGNAL_RATE_REFILL_PER_SEC);
        signal.try_take(0.0); // The subscription preceded the writer.
        Self {
            signal,
            data: TokenBucket::new(
                DATA_RATE_CAPACITY - DATA_RATE_REFILL_PER_SEC / 4,
                DATA_RATE_REFILL_PER_SEC,
            ),
            bytes: Self::BYTE_BURST,
            last_ms: 0.0,
        }
    }

    fn admit(&mut self, frame: &SocketWrite, now_ms: f64) -> bool {
        match frame.lane {
            Some(RelayLane::Data) => {
                let elapsed = (now_ms - self.last_ms) / 1_000.0;
                self.bytes = (self.bytes + elapsed * DATA_BYTE_RATE_REFILL_PER_SEC as f64)
                    .min(Self::BYTE_BURST);
                self.last_ms = now_ms;
                let cost = frame.message.len().max(1) as f64;
                if self.bytes < cost || !self.data.try_take(now_ms) {
                    return false;
                }
                self.bytes -= cost;
                true
            }
            Some(RelayLane::Signal) => self.signal.try_take(now_ms),
            None => true,
        }
    }
}

impl SocketWrite {
    fn expired(&self, paused_until: &AtomicU64) -> bool {
        self.lane == Some(RelayLane::Data)
            && self.queued_at_ms < paused_until.load(Ordering::Acquire)
    }
}

async fn run_socket_writer<W>(
    mut sink: W,
    mut receiver: mpsc::Receiver<SocketWrite>,
    paused_until: Arc<AtomicU64>,
) -> Result<(), SessionError>
where
    W: futures_util::Sink<Message> + Unpin,
    W::Error: std::fmt::Display,
{
    const MAX_BATCH_FRAMES: usize = 16;
    const MAX_BATCH_BYTES: usize = 512 * 1024;
    let started = tokio::time::Instant::now();
    let mut limits = WriterBudget::new();
    let mut pending: Option<SocketWrite> = None;
    let now_ms = || started.elapsed().as_secs_f64() * 1_000.0;

    loop {
        let first = match pending.take() {
            Some(frame) => frame,
            None => match receiver.recv().await {
                Some(frame) => frame,
                None => break,
            },
        };
        while !first.expired(&paused_until) && !limits.admit(&first, now_ms()) {
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
        if first.expired(&paused_until) {
            continue;
        }
        let mut batch_frames = 1usize;
        let mut batch_bytes = first.message.len();
        tokio::time::timeout(Duration::from_secs(10), sink.feed(first.message))
            .await
            .map_err(|_| SessionError::Websocket("outbound socket stalled".into()))?
            .map_err(|error| SessionError::Websocket(error.to_string()))?;

        // Coalesce immediately available queued frames that already have budget
        // into a single TCP flush to cut write syscalls during multi-chunk bursts.
        while batch_frames < MAX_BATCH_FRAMES && batch_bytes < MAX_BATCH_BYTES {
            match receiver.try_recv() {
                Ok(next) => {
                    if next.expired(&paused_until) {
                        continue;
                    }
                    if !limits.admit(&next, now_ms()) {
                        pending = Some(next);
                        break;
                    }
                    batch_frames += 1;
                    batch_bytes += next.message.len();
                    tokio::time::timeout(Duration::from_secs(10), sink.feed(next.message))
                        .await
                        .map_err(|_| SessionError::Websocket("outbound socket stalled".into()))?
                        .map_err(|error| SessionError::Websocket(error.to_string()))?;
                }
                Err(_) => break,
            }
        }

        tokio::time::timeout(Duration::from_secs(10), sink.flush())
            .await
            .map_err(|_| SessionError::Websocket("outbound socket stalled".into()))?
            .map_err(|error| SessionError::Websocket(error.to_string()))?;
    }
    tokio::time::timeout(Duration::from_secs(10), sink.close())
        .await
        .map_err(|_| SessionError::Websocket("outbound close stalled".into()))?
        .map_err(|error| SessionError::Websocket(error.to_string()))
}

async fn push_relay(
    out_tx: &mpsc::Sender<SocketWrite>,
    rendezvous_id: &str,
    envelope: &SignalingEnvelope,
    lane: RelayLane,
) -> Result<(), SessionError> {
    let payload =
        serde_json::to_string(envelope).map_err(|e| SessionError::Protocol(e.to_string()))?;
    let frame = ClientFrame::Relay {
        rendezvous_id: rendezvous_id.to_string(),
        payload,
        lane,
    };
    let text = serde_json::to_string(&frame).map_err(|e| SessionError::Protocol(e.to_string()))?;
    enqueue_socket_write(out_tx, Message::Text(text.into()), Some(lane)).await
}

/// `rtc:close` reason sent when the phone asks to ICE-restart a peer
/// connection this Host no longer has. Mirrored in
/// `lib/tauri/transport-rtc.ts:RTC_CLOSE_REASON_RESTART_WITHOUT_PEER`.
pub(crate) const RTC_CLOSE_REASON_RESTART_WITHOUT_PEER: &str = "ice-restart-without-peer";

/// What the Host does with an inbound `rtc:offer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OfferDisposition {
    /// A true ICE restart: renegotiate on the live peer so DTLS, SCTP, the
    /// data channel and the dispatcher survive and only ICE re-gathers.
    RestartLivePeer,
    /// A first offer, or a non-restart offer from a new phone-side peer
    /// connection: build a fresh [`PeerSession`].
    FreshPeer,
    /// An ICE restart for a peer this Host already tore down (the phone's
    /// signaling dropped, `peer-left` ran `teardown_all`, and the phone kept
    /// its peer connection). Refuse it with `rtc:close`.
    ///
    /// Answering it with a fresh `PeerSession` is what broke WAN sessions:
    /// the phone keeps its `RTCPeerConnection` and its data channels, Chrome
    /// applies the new DTLS fingerprint as a DTLS restart and restarts its
    /// SCTP association, but it never re-sends DCEP `DATA_CHANNEL_OPEN` for
    /// channels it already considers open. The new association therefore has
    /// no channel on the phone's stream 1, and every message the phone sends
    /// is dropped inside webrtc-rs (`DataChannelHandler.handle_read got
    /// error: Unknown PayloadProtocolIdentifier 51`) while the phone still
    /// reports the channel `open`. RPCs then time out after 30 s each.
    RefuseOrphanedRestart,
}

fn offer_disposition(ice_restart: bool, has_peer: bool) -> OfferDisposition {
    match (ice_restart, has_peer) {
        (true, true) => OfferDisposition::RestartLivePeer,
        (true, false) => OfferDisposition::RefuseOrphanedRestart,
        (false, _) => OfferDisposition::FreshPeer,
    }
}

/// Append the rendezvous room id to the signaling URL as `?rid=`. The room id
/// is a URL-safe UUID minted at pair time, so it needs no percent-encoding.
/// Preserves any pre-existing query string (`&` vs `?`).
fn append_rid(url: &str, rendezvous_id: &str) -> String {
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}rid={rendezvous_id}")
}

fn envelope_err(e: EnvelopeError) -> SessionError {
    SessionError::Protocol(format!("signaling envelope: {e}"))
}

fn fresh_id() -> String {
    let mut bytes = [0u8; 16];
    rand::fill(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decrypt the inbound relay payload, verify signature + replay, and dispatch by
/// envelope kind. May create a new `PeerSession` (on first `rtc:offer`), open
/// the relay data lane (on a `hello` that asks for it), or tear down an
/// existing peer (on `rtc:close`).
#[allow(clippy::too_many_arguments)]

fn dispatch_inbound_relay_mux(
    mux_frame: RelayMuxFrame,
    config: &ClientConfig,
    state: &SharedState,
    ps: &PeerState,
) {
    let Some(mux_hub) = ps.relay_mux.as_ref().cloned() else {
        log::warn!(
            "signaling::client[{}]: mux envelope before the relay lane was opened",
            config.device_id
        );
        return;
    };
    match mux_hub.handle_inbound(mux_frame) {
        Ok(Some(incoming)) => {
            let stream = incoming.stream;
            let device_id = config.device_id.clone();
            let state = Arc::clone(state);
            tokio::spawn(async move {
                let label = stream.channel.label();
                match stream.channel {
                    RelayMuxChannel::Terminal | RelayMuxChannel::Rfb => {
                        if let Err(error) = authorize_datachannel(label, &device_id).await {
                            log::warn!(
                                "signaling::client: relay mux {label} refused: {}",
                                error.code
                            );
                            stream.close(Some(error.code.to_string())).await;
                            return;
                        }
                        match stream.channel {
                            RelayMuxChannel::Terminal => {
                                crate::ws_terminal::proxy_terminal_relay_mux(
                                    stream, device_id, state,
                                )
                                .await;
                            }
                            RelayMuxChannel::Rfb => {
                                crate::ws_remote_desktop::proxy_rfb_relay_mux(stream, device_id)
                                    .await;
                            }
                            RelayMuxChannel::Worker => unreachable!(),
                        }
                    }
                    RelayMuxChannel::Worker => {
                        log::info!(
                            "signaling::client[{device_id}]: relay mux worker stream {} opened",
                            stream.stream_id
                        );
                    }
                }
            });
        }
        Ok(None) => {}
        Err(error) => {
            log::warn!(
                "signaling::client[{}]: dropped invalid relay mux frame: {error}",
                config.device_id
            );
        }
    }
}

async fn handle_relay(
    from_role: PeerRole,
    from_session_id: &str,
    payload: &str,
    config: &ClientConfig,
    state: &SharedState,
    out_tx: &mpsc::Sender<SocketWrite>,
    next_seq: &mut u64,
    crypto: &mut SessionCrypto,
    ps: &mut PeerState,
) -> Result<(), SessionError> {
    let envelope: SignalingEnvelope = serde_json::from_str(payload)
        .map_err(|e| SessionError::Protocol(format!("relay envelope json: {e}")))?;
    let Some(peer_crypto) = crypto.peer.as_ref() else {
        log::warn!(
            "signaling::client[{}]: relay before peer auth",
            config.device_id
        );
        return Ok(());
    };
    if from_role != PeerRole::Mobile
        || from_session_id != peer_crypto.proof.session_id
        || envelope.session_id != peer_crypto.proof.session_id
        || envelope.epoch != peer_crypto.proof.epoch
    {
        log::warn!(
            "signaling::client[{}]: rejected relay session metadata",
            config.device_id
        );
        return Ok(());
    }
    let body = match verify_and_decrypt_envelope(
        &envelope,
        &config.rendezvous_id,
        PeerRole::Mobile,
        &config.room_descriptor.mobile_signing_key,
        &peer_crypto.inbound_key,
        now_ms(),
    ) {
        Ok(body) => body,
        Err(error) => {
            log::warn!(
                "signaling::client[{}]: rejected envelope: {error}",
                config.device_id
            );
            return Ok(());
        }
    };
    if let Err(e) = crypto
        .replay
        .observe(&envelope.epoch, envelope.seq, now_ms())
    {
        log::warn!(
            "signaling::client[{}]: replay detected: {e}",
            config.device_id
        );
        return Ok(());
    }

    if let Some(room) = config.pairing.as_ref() {
        return handle_pairing_envelope(
            room,
            envelope.kind,
            body,
            config,
            state,
            out_tx,
            next_seq,
            crypto,
        )
        .await;
    }

    match envelope.kind {
        EnvelopeKind::Hello => {
            log::debug!(
                "signaling::client[{}]: hello from {}",
                config.device_id,
                from_role.as_str()
            );
            if hello_wants_relay(&body) {
                let binary = crypto.negotiate_binary(&body);
                open_relay_lane(config, state, ps);
                // Answer so the peer knows the lane is live on this end. A
                // Host built before the lane never replies, and the peer
                // then waits for the DataChannel exactly as before.
                let reply = crypto.build_outbound(
                    &config.rendezvous_id,
                    *next_seq,
                    EnvelopeKind::Hello,
                    &json!({ "deviceId": "host", "relay": true, "relayMux": true, "eventBarrier": true, "relayBinaryData": binary }),
                )?;
                *next_seq += 1;
                push_relay(out_tx, &config.rendezvous_id, &reply, RelayLane::Signal).await?;
                if ps.peer_session.is_none() {
                    config.tier_writer.set(DeviceTier::Relayed);
                }
            }
        }
        EnvelopeKind::Data => {
            let parsed = serde_json::from_value::<DataBody>(body)
                .map_err(|e| SessionError::Protocol(format!("data envelope: {e}")))?;
            if let Some(mux_frame) = parsed.mux {
                dispatch_inbound_relay_mux(mux_frame, config, state, ps);
                return Ok(());
            }
            ps.receive_data(parsed.into_bytes()?)?;
        }
        EnvelopeKind::RtcOffer => {
            let sdp = body
                .get("sdp")
                .and_then(Value::as_str)
                .ok_or_else(|| SessionError::Protocol("rtc:offer missing sdp".into()))?;
            let ice_restart = body
                .get("iceRestart")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let disposition = offer_disposition(ice_restart, ps.peer_session.is_some());
            if disposition == OfferDisposition::RefuseOrphanedRestart {
                log::warn!(
                    "signaling::client[{}]: refusing ICE-restart offer: no live peer connection \
                     to restart; asking the phone to negotiate a new one",
                    config.device_id
                );
                // Candidates trickled for the refused restart belong to a
                // peer connection that will never be answered.
                ps.pending_remote_ice.clear();
                let close = crypto.build_outbound(
                    &config.rendezvous_id,
                    *next_seq,
                    EnvelopeKind::RtcClose,
                    &json!({ "reason": RTC_CLOSE_REASON_RESTART_WITHOUT_PEER }),
                )?;
                *next_seq += 1;
                push_relay(out_tx, &config.rendezvous_id, &close, RelayLane::Signal).await?;
            } else if disposition == OfferDisposition::RestartLivePeer {
                // True ICE restart: renegotiate on the EXISTING peer so DTLS,
                // the data channel, and the dispatcher all survive — only ICE
                // re-gathers. `accept_offer` (set_remote_description +
                // create_answer + set_local_description) on the live PC
                // produces an answer carrying fresh ICE credentials; the
                // peer's existing event handler keeps relaying new ICE
                // candidates. Mirrors the mobile `attemptIceRestart` path in
                // `lib/tauri/transport-rtc.ts`.
                let existing = ps
                    .peer_session
                    .as_ref()
                    .expect("peer_session is_some checked above");
                let answer_sdp = existing
                    .accept_offer(sdp.to_string())
                    .await
                    .map_err(|e| SessionError::Protocol(format!("accept_offer(restart): {e}")))?;
                let answer = crypto.build_outbound(
                    &config.rendezvous_id,
                    *next_seq,
                    EnvelopeKind::RtcAnswer,
                    &json!({ "sdp": answer_sdp }),
                )?;
                *next_seq += 1;
                push_relay(out_tx, &config.rendezvous_id, &answer, RelayLane::Signal).await?;
            } else {
                // First offer (or a non-restart re-offer): build a fresh peer.
                // A prior peer, if any, is dropped below.
                let (ice_tx, ice_rx) = mpsc::channel(ICE_QUEUE_CAPACITY);
                let (state_tx, state_rx) = mpsc::channel(STATE_QUEUE_CAPACITY);
                // In relay mode the DataChannel feeds the dispatcher that the
                // `hello` already spawned, through the same inbound queue the
                // relay lane uses. Otherwise a fresh queue + dispatcher pair
                // is created for this peer, exactly as before the relay.
                let (data_tx, fresh_data_rx) = match ps.relay_data_tx.clone() {
                    Some(tx) => (tx, None),
                    None => {
                        let (tx, rx) = mpsc::channel(INBOUND_FRAME_QUEUE_CAPACITY);
                        (tx, Some(rx))
                    }
                };
                let callbacks = PeerCallbacks {
                    outbound_ice: ice_tx,
                    inbound_data: data_tx,
                    terminal_channel: Arc::new({
                        let state = Arc::clone(state);
                        let device_id = config.device_id.clone();
                        move |channel, tag| {
                            let state = Arc::clone(&state);
                            let device_id = device_id.clone();
                            tokio::spawn(async move {
                                attach_direct_datachannel(
                                    channel, tag, device_id, state,
                                )
                                .await;
                            });
                        }
                    }),
                    rfb_channel: Arc::new({
                        let state = Arc::clone(state);
                        let device_id = config.device_id.clone();
                        move |channel, tag| {
                            let state = Arc::clone(&state);
                            let device_id = device_id.clone();
                            tokio::spawn(async move {
                                attach_direct_datachannel(
                                    channel, tag, device_id, state,
                                )
                                .await;
                            });
                        }
                    }),
                    state_change: state_tx,
                };
                let new_peer = PeerSession::new(config.ice_servers.clone(), callbacks)
                    .await
                    .map_err(|e| SessionError::Protocol(format!("peer build: {e}")))?;
                let new_peer = Arc::new(new_peer);

                // Generate the SDP answer and relay it back as a signed envelope.
                let answer_sdp = new_peer
                    .accept_offer(sdp.to_string())
                    .await
                    .map_err(|e| SessionError::Protocol(format!("accept_offer: {e}")))?;
                for candidate in ps.pending_remote_ice.drain() {
                    if let Err(e) = new_peer.add_remote_ice(candidate).await {
                        log::warn!(
                            "signaling::client[{}]: queued addRemoteIce failed: {e}",
                            config.device_id
                        );
                    }
                }
                let answer = crypto.build_outbound(
                    &config.rendezvous_id,
                    *next_seq,
                    EnvelopeKind::RtcAnswer,
                    &json!({ "sdp": answer_sdp }),
                )?;
                *next_seq += 1;
                push_relay(out_tx, &config.rendezvous_id, &answer, RelayLane::Signal).await?;

                // Retire the previous peer (the dispatcher survives in relay
                // mode and is replaced otherwise).
                if let Some(old) = ps.peer_session.take() {
                    old.close().await;
                }
                ps.peer_ice_rx = Some(ice_rx);
                ps.peer_state_rx = Some(state_rx);

                match (ps.carrier.clone(), fresh_data_rx) {
                    (Some(carrier), None) => {
                        // Relay mode: the running dispatcher now has a
                        // DataChannel to prefer.
                        carrier.attach_peer(Arc::clone(&new_peer)).await;
                    }
                    (_, Some(data_rx)) => {
                        // DataChannel-only peer: dispatcher per peer, as before.
                        // Wrapping in tokio::spawn means the rest of the
                        // session loop continues to drive ICE / outbound while
                        // the DC is still negotiating.
                        let carrier = DataCarrier::datachannel_only(Arc::clone(&new_peer));
                        let handle = spawn_dispatcher(
                            Arc::clone(&carrier),
                            data_rx,
                            state.clone(),
                            config.device_id.clone(),
                        );
                        if let Some(old) = ps.dispatcher.take() {
                            old.abort();
                        }
                        ps.dispatcher = Some(DispatcherGuard::new(carrier, handle));
                    }
                    (None, None) => unreachable!("relay_data_tx implies a carrier"),
                }
                ps.peer_session = Some(new_peer);
            }
        }
        EnvelopeKind::RtcAnswer => {
            // We are always the answerer in the desktop role. Receiving an
            // answer suggests the mobile is confused; log + drop.
            log::warn!(
                "signaling::client[{}]: unexpected rtc:answer from {}",
                config.device_id,
                from_role.as_str()
            );
        }
        EnvelopeKind::RtcIce => {
            let candidate = body
                .get("candidate")
                .cloned()
                .ok_or_else(|| SessionError::Protocol("rtc:ice missing candidate".into()))?;
            let init: RTCIceCandidateInit = serde_json::from_value(candidate)
                .map_err(|e| SessionError::Protocol(format!("ice candidate: {e}")))?;
            if let Some(peer) = ps.peer_session.as_ref() {
                if let Err(e) = peer.add_remote_ice(init).await {
                    log::warn!(
                        "signaling::client[{}]: addRemoteIce failed: {e}",
                        config.device_id
                    );
                }
            } else {
                ps.pending_remote_ice.push(init)?;
            }
        }
        EnvelopeKind::RtcClose => {
            log::info!(
                "signaling::client[{}]: peer requested rtc:close",
                config.device_id
            );
            let relayed = ps.relay_active();
            ps.drop_peer(&config.device_id).await;
            // Mobile cleanly closed its WebRTC half. Over a relay it is still
            // here; otherwise we're back to waiting for the next offer.
            config.tier_writer.set(if relayed {
                DeviceTier::Relayed
            } else {
                DeviceTier::Awaiting
            });
        }
    }
    Ok(())
}

/// A pairing room's whole protocol: answer `hello` so the peer opens its
/// relay lane, then serve `pair.http` requests through the Host's router.
/// Everything else (offers, ICE, arbitrary RPC) is ignored: nothing here has
/// a device identity to act on.
#[allow(clippy::too_many_arguments)]
async fn handle_pairing_envelope(
    room: &super::pairing::PairingRoom,
    kind: EnvelopeKind,
    body: Value,
    config: &ClientConfig,
    state: &SharedState,
    out_tx: &mpsc::Sender<SocketWrite>,
    next_seq: &mut u64,
    crypto: &mut SessionCrypto,
) -> Result<(), SessionError> {
    use super::dispatch::{ErrorBody, InboundRpc, OutboundFrame, ResponseFrame};
    use super::pairing::{self, PairHttpRequest, PAIR_HTTP_METHOD};

    match kind {
        EnvelopeKind::Hello => {
            if !hello_wants_relay(&body) {
                return Ok(());
            }
            let binary = crypto.negotiate_binary(&body);
            let reply = crypto.build_outbound(
                &config.rendezvous_id,
                *next_seq,
                EnvelopeKind::Hello,
                &json!({ "deviceId": "host", "relay": true, "relayBinaryData": binary }),
            )?;
            *next_seq += 1;
            push_relay(out_tx, &config.rendezvous_id, &reply, RelayLane::Signal).await
        }
        EnvelopeKind::Data => {
            let bytes = serde_json::from_value::<DataBody>(body)
                .map_err(|e| SessionError::Protocol(format!("data envelope: {e}")))?
                .into_bytes()?;
            use super::datachannel_framing::{ack, cancel, ReassemblyResult};
            let peer = crypto
                .peer
                .as_mut()
                .ok_or_else(|| SessionError::Protocol("mobile peer is not authenticated".into()))?;
            let bytes = match peer.pairing_chunks.accept(&bytes, now_ms()) {
                ReassemblyResult::Message { bytes, message_id } => {
                    if let Some(id) = message_id {
                        crypto
                            .send_data(
                                out_tx,
                                &config.rendezvous_id,
                                next_seq,
                                RelayFrame::Text(ack(&id)),
                            )
                            .await?;
                    }
                    bytes
                }
                ReassemblyResult::Cancel { message_id, reason } if !message_id.is_empty() => {
                    return crypto
                        .send_data(
                            out_tx,
                            &config.rendezvous_id,
                            next_seq,
                            RelayFrame::Text(cancel(&message_id, reason)),
                        )
                        .await;
                }
                _ => return Ok(()),
            };
            let Ok(rpc) = serde_json::from_slice::<InboundRpc>(&bytes) else {
                log::debug!(
                    "signaling::client[{}]: ignoring non-RPC frame in a pairing room",
                    config.device_id
                );
                return Ok(());
            };
            let refused = |code: &str, message: &str| ResponseFrame {
                id: rpc.id.clone(),
                ok: false,
                result: None,
                error: Some(ErrorBody::simple(code, message)),
            };
            let response = if rpc.method != PAIR_HTTP_METHOD {
                refused("pair_method_only", "a pairing room only answers pair.http")
            } else if room.is_redeemed() {
                refused("pair_room_closed", "pairing room already redeemed")
            } else {
                match serde_json::from_value::<PairHttpRequest>(rpc.params) {
                    Err(error) => refused("pair_invalid_request", &error.to_string()),
                    Ok(request) => match pairing::admit(&request, room.expires_at_ms, now_ms()) {
                        Err(reason) => refused(reason.code(), "pairing request refused"),
                        Ok(()) => {
                            let token = request.path.split('?').next() == Some("/api/auth/token");
                            match pairing::answer(room, state, request, "127.0.0.1").await {
                                Err(error) => refused("pair_router_failed", &error),
                                Ok(answer) => {
                                    if token && (200..300).contains(&answer.status) {
                                        room.mark_redeemed();
                                    }
                                    ResponseFrame {
                                        id: rpc.id,
                                        ok: true,
                                        result: Some(
                                            serde_json::to_value(answer).map_err(|e| {
                                                SessionError::Protocol(e.to_string())
                                            })?,
                                        ),
                                        error: None,
                                    }
                                }
                            }
                        }
                    },
                }
            };
            let frame = OutboundFrame::Response(response);
            let bytes =
                serde_json::to_vec(&frame).map_err(|e| SessionError::Protocol(e.to_string()))?;
            let message_id = uuid::Uuid::new_v4().to_string();
            let frames = super::datachannel_framing::encode_message(&bytes, &message_id)
                .map_err(|e| SessionError::Protocol(e.to_string()))?;
            for frame in frames {
                crypto
                    .send_data(
                        out_tx,
                        &config.rendezvous_id,
                        next_seq,
                        RelayFrame::SensitiveText(frame),
                    )
                    .await?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Open the relay data lane for the authenticated peer: one carrier, one
/// dispatcher, and this task's two ends of the relay path. Idempotent for a
/// peer that says `hello` twice (a signaling reconnect re-sends it).
fn open_relay_lane(config: &ClientConfig, state: &SharedState, ps: &mut PeerState) {
    if let Some(carrier) = ps.carrier.as_ref() {
        carrier.set_relay_open(true);
        return;
    }
    let (relay_tx, relay_rx) = mpsc::channel(RELAY_OUTBOUND_QUEUE);
    let (data_tx, data_rx) = mpsc::channel(INBOUND_FRAME_QUEUE_CAPACITY);
    let relay_mux = RelayMuxHub::new(relay_tx.clone());
    let carrier = DataCarrier::with_relay(relay_tx);
    carrier.pause_relay_data_for(
        ps.paused_until
            .load(Ordering::Acquire)
            .saturating_sub(now_ms() as u64),
    );
    let handle = spawn_dispatcher(
        Arc::clone(&carrier),
        data_rx,
        state.clone(),
        config.device_id.clone(),
    );
    if let Some(old) = ps.dispatcher.take() {
        old.abort();
    }
    ps.dispatcher = Some(DispatcherGuard::new(Arc::clone(&carrier), handle));
    ps.carrier = Some(carrier);
    ps.relay_mux = Some(relay_mux);
    ps.relay_out_rx = Some(relay_rx);
    ps.relay_data_tx = Some(data_tx);
    log::info!(
        "signaling::client[{}]: relay data lane open",
        config.device_id
    );
}

#[cfg(test)]
mod tests {
    #[test]
    fn binary_data_requires_a_relay_capability_on_this_subscription() {
        use super::*;
        let pinned = ServerFrame::Subscribed {
            rendezvous_id: "room".into(),
            peers: vec![],
        };
        assert!(!relay_binary_advertised(
            &serde_json::to_string(&pinned).unwrap()
        ));
        let mut advertised = serde_json::to_value(pinned).unwrap();
        advertised["capabilities"] = json!({ "relayBinaryData": true });
        assert!(relay_binary_advertised(&advertised.to_string()));
    }

    #[test]
    fn every_peer_datachannel_label_and_direct_adapter_is_classified_and_gated() {
        use std::collections::BTreeSet;
        use super::*;
        let peer = include_str!("../../../cognia-companion-connectivity/src/signaling/peer.rs");
        let labels: BTreeSet<_> = peer.lines().filter(|line| line.starts_with("pub const ") && line.contains("DATACHANNEL_LABEL:"))
            .map(|line| line.split('"').nth(1).unwrap()).collect();
        let classified: BTreeSet<_> = DATA_CHANNEL_SURFACES.iter().map(|surface| surface.label).collect();
        assert_eq!(labels, classified);
        assert_eq!(classified.len(), DATA_CHANNEL_SURFACES.len());
        let callbacks = peer.split("pub struct PeerCallbacks {").nth(1).unwrap().split("\n}").next().unwrap();
        let direct: BTreeSet<_> = callbacks.lines().filter(|line| line.contains("dyn Fn(Arc<dyn DataChannel>"))
            .map(|line| line.trim().strip_prefix("pub ").unwrap().split(':').next().unwrap()).collect();
        let expected: BTreeSet<_> = DATA_CHANNEL_SURFACES.iter().filter_map(|surface| match surface.adapter {
            DataChannelAdapter::Terminal => Some("terminal_channel"),
            DataChannelAdapter::RemoteDesktop => Some("rfb_channel"),
            DataChannelAdapter::Dispatch => None,
        }).collect();
        assert_eq!(direct, expected, "a new adapter must enter Host admission");
        let client = include_str!("client.rs");
        let wiring = client.split("let callbacks = PeerCallbacks {").nth(1).unwrap().split("state_change:").next().unwrap();
        for callback in direct {
            let body = wiring.split(&format!("{callback}: Arc::new(")).nth(1).unwrap().split("}),").next().unwrap();
            assert!(body.contains("attach_direct_datachannel("), "{callback} bypasses admission");
        }
        let attachment = client.split("async fn attach_direct_datachannel(").nth(1).unwrap()
            .split("/// Reconnect backoff").next().unwrap();
        let gate = attachment.find("authorize_datachannel(").unwrap();
        for adapter in ["proxy_terminal_datachannel(", "proxy_rfb_datachannel("] {
            assert!(gate < attachment.find(adapter).unwrap(), "{adapter} attaches before admission");
            assert_eq!(client.split("#[cfg(test)]").next().unwrap().matches(adapter).count(), 1,
                "{adapter} must only attach through the gated function");
        }
        let policy = crate::host_surface_policy::POLICY.as_ref().unwrap();
        for surface in DATA_CHANNEL_SURFACES { assert!(policy.get(surface.capability).is_some()); }
        assert!(datachannel_surface("unclassified").is_none());
    }

    #[tokio::test]
    async fn datachannel_classes_obey_host_standing_and_control_plane_only_in_both_modes() {
        use super::*;
        use crate::host_surface_gate::{decide, Person, Refusal, StandingProvider};
        use crate::deployment::DeploymentMode;
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct Standing { outcome: u8, calls: AtomicUsize }
        #[async_trait::async_trait]
        impl StandingProvider for Standing {
            fn person(&self, _: &crate::middleware::DeviceContext) -> Result<Person, Refusal> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(Person { org: "org_acme".into(), user: "usr_alice".into() })
            }
            async fn actions(&self, _: &Person, _: Option<&str>) -> Result<Vec<String>, Refusal> {
                match self.outcome {
                    0 => Ok(vec!["host.global-surfaces".into()]),
                    1 => Ok(vec![]),
                    _ => Err(Refusal { status: axum::http::StatusCode::SERVICE_UNAVAILABLE, code: "host_authority_unavailable" }),
                }
            }
        }
        let principal = crate::middleware::DeviceContext { device_id: "device".into(), tenant_id: "tenant".into(), scope: "device".into(), granted_scopes: vec![], authorization_capabilities: None };
        for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
            for execution in [false, true] {
                for outcome in 0..3 {
                    for surface in DATA_CHANNEL_SURFACES {
                        let provider = Standing { outcome, calls: AtomicUsize::new(0) };
                        let result = if surface.execution && !execution {
                            Err(Refusal { status: axum::http::StatusCode::SERVICE_UNAVAILABLE, code: "execution_isolation_unavailable" })
                        } else {
                            decide(mode, execution, true, &provider, surface.capability, None, &principal, None).await
                        };
                        assert_eq!(result.is_ok(), (!surface.execution || execution) && (mode == DeploymentMode::SingleUser || outcome == 0), "{}/{mode:?}/{execution}/{outcome}", surface.label);
                        if !execution && surface.execution { assert_eq!(result.unwrap_err().code, "execution_isolation_unavailable"); }
                        if mode == DeploymentMode::SingleUser || (!execution && surface.execution) { assert_eq!(provider.calls.load(Ordering::SeqCst), 0); }
                    }
                }
            }
        }
    }

    #[test]
    fn reconnect_delay_never_drops_below_half_the_schedule() {
        // The bug this pins: the old `random(1, base)` jitter let the *minimum*
        // delay stay at 1 ms however many times the connection had failed, so a
        // relay that always refuses was retried in a tight, never-calming loop.
        for attempt in 1..=8usize {
            let base = BACKOFF_MS[(attempt).min(BACKOFF_MS.len() - 1)];
            for entropy in [0u64, 1, u64::MAX / 2, u64::MAX] {
                let delay = reconnect_delay_ms(attempt, false, entropy);
                assert!(
                    delay >= base / 2,
                    "attempt {attempt} entropy {entropy}: {delay}ms < floor {}ms",
                    base / 2
                );
                assert!(
                    delay < base,
                    "attempt {attempt}: {delay}ms >= base {base}ms"
                );
            }
        }
    }

    #[test]
    fn reconnect_delay_still_spreads_within_its_window() {
        // Equal jitter, not a fixed delay — two different entropy values must
        // land on different delays or the anti-thundering-herd property is gone.
        let low = reconnect_delay_ms(3, false, 0);
        let high = reconnect_delay_ms(3, false, BACKOFF_MS[3] / 2 - 1);
        assert!(high > low, "expected spread, got {low}ms and {high}ms");
    }

    #[test]
    fn reconnect_delay_grows_with_the_attempt_count() {
        let first = reconnect_delay_ms(1, false, 0);
        let last = reconnect_delay_ms(BACKOFF_MS.len() + 5, false, 0);
        assert!(last > first, "{last}ms should exceed {first}ms");
        assert_eq!(last, BACKOFF_MS[BACKOFF_MS.len() - 1] / 2);
    }

    #[test]
    fn a_refused_relay_backs_off_far_further_than_an_unreachable_one() {
        let refused = reconnect_delay_ms(1, true, 0);
        let unreachable = reconnect_delay_ms(1, false, 0);
        assert_eq!(refused, REJECTED_BACKOFF_MS / 2);
        assert!(refused > unreachable * 10);
    }

    #[test]
    fn only_a_4xx_handshake_counts_as_a_refusal() {
        // The exact text tokio-tungstenite produces for an undeployed relay.
        assert!(is_permanent_rejection(
            "websocket: HTTP error: 404 Not Found"
        ));
        assert!(is_permanent_rejection("websocket: HTTP error: 401"));
        assert!(is_permanent_rejection(
            "websocket: HTTP error: 403 Forbidden"
        ));
        // Transient: these do clear on their own, so they keep the fast schedule.
        assert!(!is_permanent_rejection(
            "websocket: HTTP error: 502 Bad Gateway"
        ));
        assert!(!is_permanent_rejection("websocket: HTTP error: 503"));
        assert!(!is_permanent_rejection(
            "websocket: signaling connect timed out"
        ));
        assert!(!is_permanent_rejection("websocket: stream ended"));
        assert!(!is_permanent_rejection("protocol: bad frame"));
    }

    use super::*;
    use crate::{
        deny_list::DenyList, desktop_messages_bridge::DesktopMessagesBridge,
        desktop_writes_bridge::DesktopWritesBridge, event_bus::EventBus,
        idempotency::IdempotencyCache, push::PushTokenRegistry, rate_limit::RateLimiter,
        sync_bridge::SyncBridge, sync_registry::SyncTableRegistry, CompanionState,
    };
    use cognia_signaling_core::protocol::derive_room_id;
    use parking_lot::RwLock;

    #[test]
    fn offer_disposition_restarts_only_a_live_peer() {
        // True ICE restart: reuse the live peer.
        assert_eq!(
            offer_disposition(true, true),
            OfferDisposition::RestartLivePeer
        );
        // First/non-restart offer, with or without a peer → fresh build
        // (the phone made a new peer connection; full renegotiation).
        assert_eq!(offer_disposition(false, true), OfferDisposition::FreshPeer);
        assert_eq!(offer_disposition(false, false), OfferDisposition::FreshPeer);
    }

    #[test]
    fn an_ice_restart_for_a_torn_down_peer_is_refused_not_rebuilt() {
        // The phone kept its RTCPeerConnection across a signaling drop; this
        // Host's peer is gone. Rebuilding would leave the phone's open data
        // channels on an SCTP association that never saw their DCEP OPEN.
        assert_eq!(
            offer_disposition(true, false),
            OfferDisposition::RefuseOrphanedRestart
        );
        assert_eq!(
            RTC_CLOSE_REASON_RESTART_WITHOUT_PEER,
            "ice-restart-without-peer"
        );
    }

    #[tokio::test]
    async fn teardown_revokes_device_admin_leases_even_without_a_live_peer() {
        let lease = crate::admin_lease::issue(
            "rtc-teardown-device",
            vec!["external_bridge_start".into()],
            Some(600),
            true,
        )
        .unwrap();
        assert!(crate::admin_lease::validate(
            "rtc-teardown-device",
            "external_bridge_start",
            Some(&lease.token),
        )
        .is_ok());

        let mut ps = PeerState::default();
        ps.teardown_all("rtc-teardown-device").await;

        assert!(crate::admin_lease::validate(
            "rtc-teardown-device",
            "external_bridge_start",
            Some(&lease.token),
        )
        .is_err());
    }

    #[test]
    fn hello_relay_flag_is_read_from_the_body() {
        assert!(hello_wants_relay(
            &json!({ "deviceId": "d", "relay": true })
        ));
        assert!(!hello_wants_relay(&json!({ "deviceId": "d" })));
        assert!(!hello_wants_relay(
            &json!({ "deviceId": "d", "relay": "yes" })
        ));
    }

    #[test]
    fn data_body_round_trips_text_and_binary_frames() {
        let text = relay_frame_body(RelayFrame::Text(b"{\"id\":1}".to_vec()));
        let bytes = serde_json::from_value::<DataBody>(text)
            .unwrap()
            .into_bytes()
            .unwrap();
        assert_eq!(bytes, b"{\"id\":1}");
        let binary = relay_frame_body(RelayFrame::Binary(vec![0, 255, 7]));
        let bytes = serde_json::from_value::<DataBody>(binary)
            .unwrap()
            .into_bytes()
            .unwrap();
        assert_eq!(bytes, vec![0, 255, 7]);
        let empty = serde_json::from_value::<DataBody>(json!({})).unwrap();
        assert!(empty.into_bytes().is_err());
    }

    #[tokio::test]
    async fn dropping_the_peer_in_relay_mode_keeps_the_dispatcher() {
        let (relay_tx, _relay_rx) = mpsc::channel(RELAY_OUTBOUND_QUEUE);
        let carrier = DataCarrier::with_relay(relay_tx);
        let task = tokio::spawn(std::future::pending::<()>());
        let mut ps = PeerState {
            carrier: Some(Arc::clone(&carrier)),
            dispatcher: Some(DispatcherGuard::new(Arc::clone(&carrier), task)),
            ..PeerState::default()
        };
        assert!(ps.relay_active());
        ps.drop_peer("relay-device").await;
        assert!(ps.dispatcher.is_some(), "relay keeps serving without ICE");
        assert!(carrier.relay_open());
        ps.teardown_all("relay-device").await;
        assert!(ps.dispatcher.is_none());
        assert!(!carrier.relay_open());
    }

    #[test]
    fn an_established_socket_that_breaks_is_not_treated_as_a_fault() {
        assert_eq!(
            classify_failure(false, HEALTHY_RESET_AFTER),
            SessionFailure::DroppedAfterHealthy
        );
        assert_eq!(
            classify_failure(false, HEALTHY_RESET_AFTER + Duration::from_secs(600)),
            SessionFailure::DroppedAfterHealthy
        );
    }

    #[test]
    fn a_session_that_never_got_healthy_is_a_real_failure() {
        assert_eq!(
            classify_failure(false, Duration::from_secs(0)),
            SessionFailure::CannotConnect
        );
        assert_eq!(
            classify_failure(false, HEALTHY_RESET_AFTER - Duration::from_millis(1)),
            SessionFailure::CannotConnect
        );
    }

    #[test]
    fn a_refusal_stays_loud_however_long_the_socket_lived() {
        // A 4xx is a configuration problem; uptime does not excuse it, and the
        // operator needs the "check the signaling URL" line either way.
        assert_eq!(
            classify_failure(true, Duration::from_secs(0)),
            SessionFailure::CannotConnect
        );
        assert_eq!(
            classify_failure(true, HEALTHY_RESET_AFTER + Duration::from_secs(3_600)),
            SessionFailure::CannotConnect
        );
    }

    #[tokio::test]
    async fn cancellable_unwinds_a_flag_that_was_already_set() {
        // `configure` cancels and re-spawns in the same breath, so a client can
        // be cancelled before its first poll. It must not dial at all.
        let (tx, mut rx) = watch::channel(false);
        tx.send(true).unwrap();
        let result = cancellable(&mut rx, async {
            unreachable!("the operation must not be polled once cancel is set")
        })
        .await;
        assert!(matches!(result, Err(SessionError::Cancelled)));
    }

    #[tokio::test]
    async fn cancellable_unwinds_a_flag_raised_mid_handshake() {
        let (tx, mut rx) = watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let _ = tx.send(true);
        });
        // Stands in for the 8 s connect: long enough that the old code would
        // have finished the handshake before ever looking at the flag.
        let result = cancellable(&mut rx, tokio::time::sleep(Duration::from_secs(30))).await;
        assert!(matches!(result, Err(SessionError::Cancelled)));
    }

    #[tokio::test]
    async fn cancellable_passes_the_value_through_when_no_cancel_arrives() {
        let (_tx, mut rx) = watch::channel(false);
        let result = cancellable(&mut rx, async { 7u8 }).await;
        assert!(matches!(result, Ok(7)));
    }

    #[tokio::test]
    async fn cancellable_treats_a_dropped_sender_as_a_cancel() {
        // The sender lives on the `ClientHandle`; if it is gone the hub is gone.
        let (tx, mut rx) = watch::channel(false);
        drop(tx);
        let result = cancellable(&mut rx, tokio::time::sleep(Duration::from_secs(30))).await;
        assert!(matches!(result, Err(SessionError::Cancelled)));
    }

    #[tokio::test]
    async fn wait_for_cancel_resolves_when_the_sender_is_dropped() {
        let (tx, mut rx) = watch::channel(false);
        drop(tx);
        tokio::time::timeout(Duration::from_secs(1), wait_for_cancel(&mut rx))
            .await
            .expect("a closed cancel channel must resolve the arm");
    }

    #[tokio::test]
    async fn wait_for_cancel_holds_while_the_channel_is_live_and_uncancelled() {
        // The other half of the contract: an arm that resolved on a *live*
        // channel would spin the session loop just as hard. A `false` write is
        // a change, and must still not unwind the session.
        let (tx, mut rx) = watch::channel(false);
        tx.send(false).expect("send");
        let waited =
            tokio::time::timeout(Duration::from_millis(50), wait_for_cancel(&mut rx)).await;
        assert!(
            waited.is_err(),
            "a live, uncancelled channel must not unwind the session"
        );
    }

    /// A signaling client config whose signing key matches its own room
    /// descriptor, pointed at `url`.
    fn test_client_config(url: &str, device_id: &str) -> ClientConfig {
        let identity = SignalingIdentity::generate();
        let mobile = SignalingIdentity::generate();
        let mut room_descriptor = RoomDescriptor {
            room_id: String::new(),
            room_nonce: URL_SAFE_NO_PAD.encode([7u8; 16]),
            desktop_signing_key: identity.public_key_base64(),
            mobile_signing_key: mobile.public_key_base64(),
            not_after: now_ms() + 600_000,
        };
        room_descriptor.room_id = derive_room_id(&room_descriptor);
        let rendezvous_id = room_descriptor.room_id.clone();
        ClientConfig {
            pairing: None,
            signaling_url: url.to_string(),
            rendezvous_id: rendezvous_id.clone(),
            room_descriptor,
            signaling_key_ref: "test-key-ref".into(),
            signing_private_key: URL_SAFE_NO_PAD.encode(identity.private_bytes()),
            device_id: device_id.to_string(),
            ice_servers: Vec::new(),
            tier_writer: super::super::SignalingHub::new()
                .new_tier_writer(&rendezvous_id, device_id),
        }
    }

    fn test_shared_state() -> SharedState {
        Arc::new(CompanionState {
            secret: RwLock::new(vec![0u8; 32]),
            deny_list: Arc::new(DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: SyncBridge::new(),
            desktop_messages_bridge: DesktopMessagesBridge::new(),
            desktop_writes_bridge: DesktopWritesBridge::new(),
            sync_registry: SyncTableRegistry::with_defaults(),
            rate_limiter: RateLimiter::with_defaults(),
            push_tokens: PushTokenRegistry::new(),
        })
    }

    /// Minimal stand-in for the rendezvous relay: completes the WebSocket
    /// upgrade, issues a live challenge, and reports the moment the client's
    /// `Subscribe` lands. That frame is the last thing `run_one_session` sends
    /// before entering its `select!` loop, so the report is the signal that the
    /// loop, and nothing earlier, is what observes the cancel.
    async fn stub_relay(replace: bool) -> (String, tokio::sync::oneshot::Receiver<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stub relay");
        // The path matters: `append_rid` only adds a query, so a pathless URL
        // would put `GET ?rid=... HTTP/1.1` on the wire and the upgrade would
        // be refused as an invalid request target. Real rendezvous URLs are
        // always `wss://host/signaling`.
        let url = format!(
            "ws://{}/signaling",
            listener.local_addr().expect("local addr")
        );
        let (subscribed_tx, subscribed_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let mut ws = tokio_tungstenite::accept_async(stream)
                .await
                .expect("websocket upgrade");
            let challenge = serde_json::to_string(&ServerFrame::Challenge {
                challenge: URL_SAFE_NO_PAD.encode([3u8; 32]),
                issued_at: now_ms(),
                expires_at: now_ms() + 60_000,
            })
            .expect("serialize challenge");
            ws.send(Message::Text(challenge.into()))
                .await
                .expect("send challenge");
            let mut subscribed_tx = Some(subscribed_tx);
            // Keep reading so the socket stays open: only the cancel should be
            // able to end this session.
            while let Some(Ok(frame)) = ws.next().await {
                if matches!(frame, Message::Text(_)) {
                    if let Some(tx) = subscribed_tx.take() {
                        let _ = tx.send(());
                        if replace {
                            ws.send(Message::Text(
                                json!({"kind":"error","code":"session_replaced","message":"new session"})
                                    .to_string().into()
                            )).await.unwrap();
                        }
                    }
                }
            }
        });
        (url, subscribed_rx)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_dropped_cancel_sender_unwinds_the_session_loop() {
        // Every removal path today sends `true` before dropping, but that is
        // not what makes them safe: `ClientHandle` documents dropping without a
        // shutdown, and `cancel_one` defers the send to a spawned task, so a
        // runtime that shuts down first drops the sender with nothing sent.
        // With `changed()` in the loop's first `biased;` arm, a sender that is
        // gone answers `Err` on every poll and the session spins at 100% CPU
        // instead of unwinding.
        //
        // The session deliberately runs on its own thread and runtime rather
        // than `tokio::spawn`. A spinning task never reaches a yield point, so
        // it can be neither cancelled nor joined: dropping a runtime that owns
        // one blocks forever, and a regression would hang `cargo test` instead
        // of failing it. On a detached thread the spin cannot block this test's
        // runtime or the harness process, so the timeout below reports the
        // regression and the run moves on.
        let (url, subscribed) = stub_relay(false).await;
        let config = test_client_config(&url, "rtc-cancel-drop-device");
        let state = test_shared_state();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (outcome_tx, outcome_rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("session runtime");
            let outcome = runtime.block_on(run_one_session(&config, state, cancel_rx));
            let _ = outcome_tx.send(matches!(outcome, Err(SessionError::Cancelled)));
        });

        tokio::time::timeout(Duration::from_secs(5), subscribed)
            .await
            .expect("the client should subscribe within 5s")
            .expect("the relay should report the subscribe");

        drop(cancel_tx);

        let cancelled = tokio::time::timeout(Duration::from_secs(2), outcome_rx)
            .await
            .expect("a dropped cancel sender must unwind the session, not spin")
            .expect("the session thread should report an outcome");
        assert!(cancelled, "the session should unwind as `Cancelled`");
    }

    fn pairing_config(url: &str, router: axum::Router) -> (ClientConfig, SignalingIdentity) {
        let mut config = test_client_config(url, "pairing-test");
        config.pairing = Some(super::super::pairing::PairingRoom::with_router(router));
        let mobile = SignalingIdentity::generate();
        config.room_descriptor.mobile_signing_key = mobile.public_key_base64();
        config.rendezvous_id = derive_room_id(&config.room_descriptor);
        config.room_descriptor.room_id = config.rendezvous_id.clone();
        (config, mobile)
    }

    fn local_pairing_config() -> (ClientConfig, SignalingIdentity) {
        let port: u16 = std::env::var("COGNIA_TEST_RELAY_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let url = format!("ws://127.0.0.1:{port}/signaling");
        let router = axum::Router::new()
            .route(
                "/api/auth/config",
                axum::routing::post(|| async { "x".repeat(224 * 1024) }),
            )
            .route(
                "/api/auth/device/register",
                axum::routing::post(|| async { "registered" }),
            )
            .route(
                "/api/auth/device/challenge",
                axum::routing::post(|| async { "challenge" }),
            )
            .route(
                "/api/auth/token",
                axum::routing::post(|| async { "issued" }),
            );
        pairing_config(&url, router)
    }

    #[tokio::test]
    #[ignore = "Requires the app Node dependencies and a local relay at COGNIA_TEST_RELAY_PORT"]
    async fn local_relay_application_pairing() {
        use super::super::{install_hub, SignalingHub};
        use tokio::io::AsyncWriteExt;
        let (config, mobile) = local_pairing_config();
        let invite = serde_json::to_vec(&json!({
            "url": config.signaling_url,
            "room": config.room_descriptor,
            "mobilePrivateKeyJwk": mobile.to_jwk()
        }))
        .unwrap();
        let hub = SignalingHub::new();
        install_hub(Some(&hub));
        let room = config.pairing.clone().unwrap();
        let rid = config.rendezvous_id.clone();
        let handle = spawn(config, test_shared_state());
        hub.pairing_rooms.lock().insert(rid, handle);
        let mut child = tokio::process::Command::new("node")
            .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .args(["--import", "tsx", "scripts/smoke/signaling-pair.ts"])
            .stdin(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(&invite).await.unwrap();
        let status = tokio::time::timeout(Duration::from_secs(45), child.wait())
            .await
            .expect("application pairing timed out")
            .unwrap();
        install_hub(None);
        assert!(status.success());
        assert!(room.is_redeemed());
        assert!(hub.open_pairing_room_ids().is_empty());
    }

    #[tokio::test]
    #[ignore = "Requires local Axum or workerd at COGNIA_TEST_RELAY_PORT"]
    async fn local_relay_finishes_slow_pairing_and_delivers_the_final_reply() {
        use super::super::{install_hub, SignalingHub};
        let (config, mobile) = local_pairing_config();
        let url = config.signaling_url.clone();
        let room = config.pairing.clone().unwrap();
        let rid = config.rendezvous_id.clone();
        let (mut ws, _) = connect_async(append_rid(&url, &rid)).await.unwrap();
        async fn next<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
            stream: &mut tokio_tungstenite::WebSocketStream<T>,
        ) -> Message {
            tokio::time::timeout(Duration::from_secs(3), stream.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
        }
        let parse =
            |frame: Message| serde_json::from_str::<ServerFrame>(frame.to_text().unwrap()).unwrap();
        let ServerFrame::Challenge { challenge, .. } = parse(next(&mut ws).await) else {
            panic!()
        };
        let key = EphemeralKey::generate();
        let proof = build_subscribe_proof(
            &config.room_descriptor,
            PeerRole::Mobile,
            fresh_id(),
            fresh_id(),
            now_ms(),
            challenge,
            &key,
            &mobile,
        );
        let send =
            |frame: ClientFrame| Message::Text(serde_json::to_string(&frame).unwrap().into());
        ws.send(send(ClientFrame::Subscribe {
            descriptor: Box::new(config.room_descriptor.clone()),
            proof: Box::new(proof.clone()),
        }))
        .await
        .unwrap();
        let subscribed = next(&mut ws).await;
        assert!(relay_binary_advertised(subscribed.to_text().unwrap()));
        let hub = SignalingHub::new();
        install_hub(Some(&hub));
        let handle = spawn(config, test_shared_state());
        hub.pairing_rooms.lock().insert(rid.clone(), handle);
        let ServerFrame::PeerJoined { peer, .. } = parse(next(&mut ws).await) else {
            panic!()
        };
        let host = peer.proof;
        let hello = build_envelope(
            &rid,
            PeerRole::Mobile,
            &proof.session_id,
            &proof.epoch,
            1,
            now_ms(),
            EnvelopeKind::Hello,
            &json!({"relay":true,"relayBinaryData":true}),
            &mobile,
            &key.derive_direction_key(&host.ecdh_public_key, &rid, PeerRole::Mobile, &proof.epoch)
                .unwrap(),
        )
        .unwrap();
        ws.send(send(ClientFrame::Relay {
            rendezvous_id: rid.clone(),
            lane: RelayLane::Signal,
            payload: serde_json::to_string(&hello).unwrap(),
        }))
        .await
        .unwrap();
        assert!(matches!(
            parse(next(&mut ws).await),
            ServerFrame::Relay {
                lane: RelayLane::Signal,
                ..
            }
        ));
        let out = derive_binary_data_direction_material(
            &key,
            &host.ecdh_public_key,
            &rid,
            PeerRole::Mobile,
            &proof.epoch,
        )
        .unwrap();
        let inbound = derive_binary_data_direction_material(
            &key,
            &host.ecdh_public_key,
            &rid,
            PeerRole::Desktop,
            &host.epoch,
        )
        .unwrap();
        let request = |seq: u64, path: &str| {
            let rpc = json!({"id":seq.to_string(),"method":"pair.http","protocolVersion":2,
                "params":{"path":format!("/api/auth/{path}"),"method":"POST"}});
            let data = encrypt_binary_data_frame(
                &rid,
                PeerRole::Mobile,
                &proof.session_id,
                &proof.epoch,
                compute_session_epoch_tag(&proof.session_id, &proof.epoch),
                seq,
                BinaryDataKind::Text,
                &serde_json::to_vec(&rpc).unwrap(),
                &out,
                false,
            )
            .unwrap();
            Message::Binary(data.into())
        };
        for seq in 1..=16 {
            ws.send(request(seq, "config")).await.unwrap();
        }
        let response = "x".repeat(224 * 1024);
        let mut reassembler = super::super::datachannel_framing::ChunkReassembler::default();
        let mut wire_bytes = 0;
        let replies = std::iter::repeat_n(("config", response.as_str()), 16).chain([
            ("device/register", "registered"),
            ("device/challenge", "challenge"),
            ("token", "issued"),
        ]);
        for (i, (path, result)) in replies.enumerate() {
            if path == "device/challenge" {
                tokio::time::sleep(Duration::from_millis(5_200)).await;
                assert!(!room.is_redeemed() && hub.open_pairing_room_ids().contains(&rid));
            }
            if path != "config" {
                ws.send(request(i as u64 + 1, path)).await.unwrap();
            }
            let reply = loop {
                use super::super::datachannel_framing::ReassemblyResult;
                let frame = next(&mut ws).await;
                if !frame.is_binary() {
                    let kind = match frame {
                        Message::Text(_) => match parse(frame) {
                            ServerFrame::PeerLeft { .. } => "peerLeft".to_string(),
                            ServerFrame::Error { code, .. } => code,
                            _ => "unexpected text".to_string(),
                        },
                        _ => "unexpected control".to_string(),
                    };
                    panic!("reply {i} interrupted by {kind} after {wire_bytes} bytes");
                }
                wire_bytes += frame.len();
                let data = decrypt_binary_data_frame(
                    &frame.into_data(),
                    &rid,
                    PeerRole::Desktop,
                    &host.session_id,
                    &host.epoch,
                    compute_session_epoch_tag(&host.session_id, &host.epoch),
                    &inbound,
                )
                .unwrap();
                assert!(!data.compressed);
                match reassembler.accept(&data.payload, now_ms()) {
                    ReassemblyResult::Message { bytes, .. } => {
                        break serde_json::from_slice::<Value>(&bytes).unwrap()
                    }
                    ReassemblyResult::Partial => continue,
                    _ => panic!("invalid reply chunk"),
                }
            };
            assert_eq!(reply["id"], (i + 1).to_string());
            assert_eq!(reply["result"]["body"], result);
        }
        assert!(wire_bytes > 4 * 1024 * 1024);
        assert!(matches!(
            parse(next(&mut ws).await),
            ServerFrame::PeerLeft {
                role: PeerRole::Desktop,
                ..
            }
        ));
        assert!(room.is_redeemed());
        assert!(hub.open_pairing_room_ids().is_empty());
        install_hub(None);
    }

    #[tokio::test]
    async fn json_pairing_reply_fits_relay_even_with_heavy_escaping() {
        let router = axum::Router::new().route(
            "/api/auth/config",
            axum::routing::get(|| async { "\\".repeat(16_000) }),
        );
        let (config, mobile) = pairing_config("ws://127.0.0.1/signaling", router);
        let room = config.pairing.clone().unwrap();
        let identity = SignalingIdentity::from_private_bytes(
            &URL_SAFE_NO_PAD.decode(&config.signing_private_key).unwrap(),
        )
        .unwrap();
        let ephemeral = EphemeralKey::generate();
        let mobile_ephemeral = EphemeralKey::generate();
        let proof = |role, key: &EphemeralKey, signer: &SignalingIdentity| {
            build_subscribe_proof(
                &config.room_descriptor,
                role,
                fresh_id(),
                fresh_id(),
                now_ms(),
                URL_SAFE_NO_PAD.encode([0u8; 32]),
                key,
                signer,
            )
        };
        let own_proof = proof(PeerRole::Desktop, &ephemeral, &identity);
        let mut crypto = SessionCrypto {
            relay_binary_supported: false,
            identity,
            ephemeral,
            own_proof,
            peer: None,
            seen_peer_sessions: Default::default(),
            replay: StrictReplayWindow::default(),
            data_replay: BinaryDataReplayWindow::default(),
            next_data_seq: 1,
        };
        crypto
            .accept_peer(
                &config.room_descriptor,
                &PeerSnapshot {
                    proof: proof(PeerRole::Mobile, &mobile_ephemeral, &mobile),
                    joined_at_ms: now_ms(),
                },
            )
            .unwrap();
        assert!(!crypto.negotiate_binary(&json!({"relayBinaryData":true})));
        crypto.relay_binary_supported = true;
        assert!(crypto.negotiate_binary(&json!({"relayBinaryData":true})));
        assert!(!crypto.negotiate_binary(&json!({"relay":true})));
        let (tx, mut rx) = mpsc::channel(16);
        let mut next_seq = 1;
        let request = json!({
            "id": "json", "method":"pair.http", "protocolVersion":2,
            "params":{"path":"/api/auth/config","method":"GET","body":"\\".repeat(16_000)}
        })
        .to_string();
        let state = test_shared_state();
        for chunk in
            super::super::datachannel_framing::encode_chunked_message(request.as_bytes(), "request")
                .unwrap()
        {
            handle_pairing_envelope(
                &room,
                EnvelopeKind::Data,
                relay_frame_body(RelayFrame::Text(chunk)),
                &config,
                &state,
                &tx,
                &mut next_seq,
                &mut crypto,
            )
            .await
            .unwrap();
        }
        drop(tx);
        let mut reassembler = super::super::datachannel_framing::ChunkReassembler::default();
        let mut reply = None;
        while let Some(write) = rx.recv().await {
            assert!(
                write.message.len() <= cognia_signaling_core::limits::DATA_MAX_FRAME_BYTES,
                "JSON wire frame is {} bytes",
                write.message.len()
            );
            let ClientFrame::Relay { payload, .. } =
                serde_json::from_str(write.message.to_text().unwrap()).unwrap()
            else {
                panic!()
            };
            let env: SignalingEnvelope = serde_json::from_str(&payload).unwrap();
            let data = verify_and_decrypt_envelope(
                &env,
                &config.rendezvous_id,
                PeerRole::Desktop,
                &config.room_descriptor.desktop_signing_key,
                &crypto.peer.as_ref().unwrap().outbound_key,
                now_ms(),
            )
            .unwrap();
            let frame = serde_json::from_value::<DataBody>(data)
                .unwrap()
                .into_bytes()
                .unwrap();
            if let super::super::datachannel_framing::ReassemblyResult::Message { bytes, .. } =
                reassembler.accept(&frame, now_ms())
            {
                reply = Some(serde_json::from_slice::<Value>(&bytes).unwrap());
            }
        }
        assert_eq!(reply.unwrap()["result"]["body"], "\\".repeat(16_000));
    }

    #[tokio::test]
    async fn full_duplex_replay_drains_while_an_rpc_waits_behind_an_ack() {
        let (input, mut dispatch) = mpsc::channel(1);
        let (output, mut relay) = mpsc::channel(1);
        let carrier = DataCarrier::with_relay(output);
        let mut ps = PeerState {
            relay_data_tx: Some(input),
            ..Default::default()
        };
        let ack = super::super::datachannel_framing::ack("replay");
        let rpc = br#"{"id":"after","method":"read","protocolVersion":2}"#.to_vec();
        ps.receive_data(ack.clone()).unwrap();
        ps.receive_data(rpc.clone()).unwrap();
        assert!(ps.pending_relay_data.is_some());
        let producer = async {
            carrier.send_bytes(vec![b'a'; 100_000]).await.unwrap();
            assert_eq!(dispatch.recv().await.unwrap(), ack);
            assert_eq!(dispatch.recv().await.unwrap(), rpc);
        };
        let session = async {
            let mut frames = 0;
            loop {
                tokio::select! {
                    result = flush_pending_data(&mut ps.pending_relay_data, ps.relay_data_tx.as_ref()) => {
                        result.unwrap();
                        break;
                    }
                    Some(_) = relay.recv() => frames += 1,
                }
            }
            assert!(frames > 1, "writer must drain before the dispatcher reads");
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(producer, session);
        })
        .await
        .expect("full input must not prevent the session from draining output");
    }

    #[tokio::test]
    async fn cancellation_leaves_a_reply_queued_while_the_writer_is_full() {
        let (writer, _reader) = mpsc::channel(4);
        for _ in 0..4 {
            enqueue_socket_write(
                &writer,
                Message::Text("queued".into()),
                Some(RelayLane::Data),
            )
            .await
            .unwrap();
        }
        let (tx, mut relay) = mpsc::channel(1);
        let frame = RelayFrame::Text(b"reply".to_vec());
        tx.send(frame.clone()).await.unwrap();
        let (cancel, mut stop) = watch::channel(false);
        let wait = cancellable(&mut stop, next_relay_frame(Some(&mut relay), &writer));
        {
            tokio::pin!(wait);
            tokio::select! {
                biased;
                _ = &mut wait => panic!("a full socket writer must leave replies queued"),
                _ = std::future::ready(()) => {}
            }
            cancel.send(true).unwrap();
            assert!(matches!(wait.await, Err(SessionError::Cancelled)));
        }
        assert_eq!(relay.try_recv().unwrap(), frame);
    }

    #[tokio::test]
    async fn final_pairing_reply_waits_for_the_writer_flush() {
        let (release, blocked) = tokio::sync::oneshot::channel();
        let sink = Box::pin(futures_util::sink::unfold(
            Some(blocked),
            |mut blocked, message: Message| async move {
                assert_eq!(message.to_text().unwrap(), "final");
                blocked.take().unwrap().await.unwrap();
                Ok::<_, std::io::Error>(blocked)
            },
        ));
        let (tx, rx) = mpsc::channel(1);
        let mut writer = tokio::task::JoinSet::new();
        writer.spawn(run_socket_writer(sink, rx, Arc::default()));
        enqueue_socket_write(&tx, Message::Text("final".into()), Some(RelayLane::Data))
            .await
            .unwrap();
        let done = finish_pairing_reply(tx, &mut writer);
        tokio::pin!(done);
        tokio::select! {
            _ = &mut done => panic!("final reply was still blocked"),
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
        }
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), done)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn quota_interrupts_queued_data_without_losing_signals_or_replaying() {
        let (tx, mut rx) = mpsc::channel(2);
        let (relay_tx, relay_rx) = mpsc::channel(2);
        let carrier = DataCarrier::with_relay(relay_tx);
        let mut ps = PeerState {
            carrier: Some(carrier.clone()),
            relay_out_rx: Some(relay_rx),
            ..Default::default()
        };
        carrier.send_bytes(b"reply".to_vec()).await.unwrap();
        enqueue_socket_write(&tx, Message::Text("old".into()), Some(RelayLane::Data))
            .await
            .unwrap();
        enqueue_socket_write(&tx, Message::Text("hello".into()), Some(RelayLane::Signal))
            .await
            .unwrap();
        ps.handle_refusal(
            "relay_quota_exceeded".into(),
            "opaque",
            r#"{"lane":"data","scope":"room","retryAfterMs":30000}"#,
        )
        .unwrap();
        let remaining = ps
            .paused_until
            .load(Ordering::Acquire)
            .saturating_sub(now_ms() as u64);
        assert!((29_000..=30_000).contains(&remaining));
        assert!(ps.relay_active());
        assert!(!carrier.relay_data_usable());
        assert!(ps.relay_out_rx.as_mut().unwrap().try_recv().is_err());
        assert!(rx.recv().await.unwrap().expired(&ps.paused_until));
        assert!(!rx.recv().await.unwrap().expired(&ps.paused_until));
        ps.handle_refusal("rate_limited".into(), "", r#"{"scope":"frame"}"#)
            .unwrap();
        assert!(matches!(
            ps.handle_refusal(
                "rate_limited".into(),
                "",
                r#"{"scope":"connection","retryAfterMs":1234}"#
            ),
            Err(SessionError::Refused {
                retry_after: Some(1234),
                ..
            })
        ));
        let message = cognia_signaling_core::limits::relay_quota_message(9000);
        ps.handle_refusal("relay_quota_exceeded".into(), &message, "{}")
            .unwrap();
        let remaining = ps
            .paused_until
            .load(Ordering::Acquire)
            .saturating_sub(now_ms() as u64);
        assert!((8000..=9000).contains(&remaining));
    }

    #[test]
    fn a_full_data_window_keeps_a_quarter_second_of_byte_headroom() {
        let mut budget = WriterBudget::new();
        let frame = SocketWrite {
            message: Message::Binary(vec![0; 32 * 1024].into()),
            lane: Some(RelayLane::Data),
            queued_at_ms: 0,
        };
        for _ in 0..112 {
            assert!(budget.admit(&frame, 0.0));
        }
        assert!(!budget.admit(&frame, 0.0));
        for _ in 0..16 {
            assert!(budget.admit(&frame, 250.0));
        }
        assert!(!budget.admit(&frame, 250.0));
    }

    #[tokio::test]
    async fn a_replaced_host_stops_without_reclaiming_the_role() {
        let (url, subscribed) = stub_relay(true).await;
        let config = test_client_config(&url, "replaced-host");
        let (_cancel, cancel_rx) = watch::channel(false);
        let task = tokio::spawn(run_with_reconnect(config, test_shared_state(), cancel_rx));
        subscribed.await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("replaced host must end its reconnect loop")
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn ice_bursts_respect_the_signal_budget_after_subscribe() {
        let (sender, receiver) = mpsc::channel(64);
        let started = tokio::time::Instant::now();
        let mut relay = cognia_signaling_core::limits::LaneBuckets::new();
        assert!(relay.try_take(RelayLane::Signal, 0.0));
        let sink = Box::pin(futures_util::sink::unfold(
            relay,
            move |mut relay, _| async move {
                let now = started.elapsed().as_secs_f64() * 1_000.0;
                assert!(
                    relay.try_take(RelayLane::Signal, now),
                    "relay would close at {now}ms"
                );
                Ok::<_, std::io::Error>(relay)
            },
        ));
        for _ in 0..24 {
            enqueue_socket_write(
                &sender,
                Message::Text("candidate".into()),
                Some(RelayLane::Signal),
            )
            .await
            .unwrap();
        }
        drop(sender);
        run_socket_writer(sink, receiver, Arc::default())
            .await
            .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(500));
    }

    #[tokio::test]
    async fn relay_writer_drains_more_than_64_frames_and_paces_data_budget() {
        let (sender, receiver) = mpsc::channel(64);
        let observed = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let record = observed.clone();
        let sink = Box::pin(futures_util::sink::unfold(
            record,
            |record, message| async move {
                record.lock().push((tokio::time::Instant::now(), message));
                Ok::<_, std::io::Error>(record)
            },
        ));
        let writer = tokio::spawn(run_socket_writer(sink, receiver, Arc::default()));
        let producer = async {
            for index in 0..512 {
                enqueue_socket_write(
                    &sender,
                    Message::Text(index.to_string().into()),
                    Some(RelayLane::Data),
                )
                .await
                .unwrap();
            }
            enqueue_socket_write(&sender, Message::Text("control".into()), None)
                .await
                .unwrap();
            drop(sender);
        };
        tokio::time::timeout(Duration::from_secs(8), producer)
            .await
            .expect("bounded queue must drain independently of its producer");
        writer.await.unwrap().unwrap();
        let sent = observed.lock();
        assert_eq!(sent.len(), 513);
        for (index, (_, frame)) in sent.iter().take(512).enumerate() {
            assert_eq!(frame.to_text().unwrap(), index.to_string());
        }
        assert!(sent[511].0.duration_since(sent[0].0) >= Duration::from_millis(3_900));
        assert_eq!(sent[512].1.to_text().unwrap(), "control");
    }

    #[tokio::test]
    async fn writer_failure_closes_the_bounded_sender() {
        let (sender, receiver) = mpsc::channel(64);
        let sink = Box::pin(futures_util::sink::unfold((), |(), _message| async {
            Err::<(), _>(std::io::Error::other("broken socket"))
        }));
        let writer = tokio::spawn(run_socket_writer(sink, receiver, Arc::default()));
        enqueue_socket_write(&sender, Message::Text("first".into()), None)
            .await
            .unwrap();
        assert!(matches!(
            writer.await.unwrap(),
            Err(SessionError::Websocket(_))
        ));
        assert!(
            enqueue_socket_write(&sender, Message::Text("after failure".into()), None)
                .await
                .is_err()
        );
    }

    #[test]
    fn append_rid_adds_query_param() {
        assert_eq!(
            append_rid("wss://host/signaling", "r1"),
            "wss://host/signaling?rid=r1"
        );
    }

    #[test]
    fn append_rid_preserves_existing_query() {
        assert_eq!(
            append_rid("wss://host/signaling?x=1", "r1"),
            "wss://host/signaling?x=1&rid=r1"
        );
    }

    #[test]
    fn pending_remote_ice_preserves_order_until_offer_exists() {
        let mut pending = PendingRemoteIce::default();
        let now = std::time::Instant::now();
        pending
            .push_at(
                RTCIceCandidateInit {
                    candidate: "candidate:first".into(),
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        pending
            .push_at(
                RTCIceCandidateInit {
                    candidate: "candidate:second".into(),
                    ..Default::default()
                },
                now,
            )
            .unwrap();

        let drained = pending.drain_at(now);
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].candidate, "candidate:first");
        assert_eq!(drained[1].candidate, "candidate:second");
        assert!(pending.drain_at(now).is_empty());
    }

    #[test]
    fn pending_remote_ice_is_bounded_and_expires_old_candidates() {
        let mut pending = PendingRemoteIce::default();
        let now = std::time::Instant::now();
        for index in 0..MAX_PENDING_REMOTE_ICE {
            pending
                .push_at(
                    RTCIceCandidateInit {
                        candidate: format!("candidate:{index}"),
                        ..Default::default()
                    },
                    now,
                )
                .unwrap();
        }
        assert!(pending
            .push_at(
                RTCIceCandidateInit {
                    candidate: "candidate:overflow".into(),
                    ..Default::default()
                },
                now,
            )
            .is_err());
        assert!(pending
            .drain_at(now + PENDING_REMOTE_ICE_TTL + Duration::from_millis(1))
            .is_empty());
    }

    // Wire-format round-trips for the shared frame types live in
    // `cognia-signaling-core::proto`; this keeps just the desktop-specific
    // contract: a Subscribe built with `PeerRole::Desktop` must hit the wire as
    // the `"desktop"` literal the server routes on.
    #[test]
    fn desktop_subscribe_frame_serializes_with_desktop_role() {
        let frame = ClientFrame::Subscribe {
            descriptor: Box::new(RoomDescriptor {
                room_id: "r1".into(),
                room_nonce: "nonce".into(),
                desktop_signing_key: "desktop-key".into(),
                mobile_signing_key: "mobile-key".into(),
                not_after: 1_800_000_000_000,
            }),
            proof: Box::new(SubscribeProof {
                room_id: "r1".into(),
                role: PeerRole::Desktop,
                session_id: "s1".into(),
                epoch: "e1".into(),
                issued_at: 1_700_000_000_000,
                challenge: "c1".into(),
                ecdh_public_key: "ephemeral-key".into(),
                signature: "signature".into(),
            }),
        };
        let text = serde_json::to_string(&frame).unwrap();
        assert!(text.contains(r#""kind":"subscribe""#));
        assert!(text.contains(r#""role":"desktop""#));
    }
}
