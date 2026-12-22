//! Authenticated LAN adapter for the durable terminal host.
//!
//! A paired client first obtains a short-lived, single-use, device-bound
//! socket ticket through the authenticated Companion channel, then opens
//! `GET /ws/terminal?ticket=…`. The WebSocket carries only canonical binary
//! terminal frames; PTY/session ownership remains in `cognia-server
//! desktop-host` and therefore survives this process or UI disconnecting.

use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::StatusCode,
    response::Response,
};
use cognia_companion_connectivity::signaling::peer::DataChannelTag;
use cognia_terminal::host::ClientIdentity;
use cognia_terminal::host_wire::{read_frame, write_frame};
use cognia_terminal::protocol::{
    FrameKind, TerminalErrorCode, TerminalFrame, HEADER_LEN, MAX_FRAME_PAYLOAD,
};
use serde::Deserialize;
use uuid::Uuid;
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use super::terminal_scope::{terminal_access, Inbound, Refresh, TerminalAccess, TerminalGate};
use super::SharedState;

const MAX_WS_FRAME_BYTES: usize = HEADER_LEN + MAX_FRAME_PAYLOAD;
const TERMINAL_DC_QUEUE_CAPACITY: usize = 128;
const TERMINAL_DC_SEND_TIMEOUT: Duration = Duration::from_secs(15);
const TERMINAL_DC_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Deserialize)]
pub struct TerminalSocketQuery {
    ticket: String,
}

pub async fn ws_terminal_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<TerminalSocketQuery>,
    State(state): State<SharedState>,
    headers: axum::http::HeaderMap,
) -> Response {
    let origin = super::web_origin::cross_origin_header(&headers);
    let remote_access_enabled =
        cognia_terminal::terminal_host_service::terminal_remote_access_enabled().await;
    let Some(store) = super::security_store::security_store() else {
        return super::api::public_error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "security_store_unavailable",
            "the security database is unavailable",
            true,
            serde_json::json!({}),
        );
    };
    let binding = match store.redeem_socket_ticket(
        &query.ticket,
        "/ws/terminal",
        "terminal",
        unix_time_secs(),
    ) {
        Ok(binding) => binding,
        Err(_) => {
            return super::api::public_error_response(
                StatusCode::UNAUTHORIZED,
                "invalid_socket_ticket",
                "terminal socket ticket is invalid, expired, or already used",
                false,
                serde_json::json!({}),
            );
        }
    };
    if !remote_access_enabled
        || terminal_access(&store, &binding.tenant_id, &binding.device_id, unix_time_secs())
            .is_none()
    {
        return super::api::public_error_response(
            StatusCode::FORBIDDEN,
            "terminal_access_forbidden",
            "remote terminal access is disabled or the device is not allowed",
            false,
            serde_json::json!({}),
        );
    }
    ws.max_message_size(MAX_WS_FRAME_BYTES)
        .max_frame_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| proxy_terminal_socket(socket, binding.device_id, state, origin))
}

fn unix_time_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// The upstream DataChannel trait is sealed. Keep the terminal's small I/O
// boundary local so timeout and overflow tests can exercise the real pumps.
#[async_trait::async_trait]
trait TerminalDataChannel: Send + Sync {
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()>;
    async fn try_send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()>;
    async fn poll(&self) -> Option<DataChannelEvent>;
    async fn close(&self) -> webrtc::error::Result<()>;
}

#[async_trait::async_trait]
impl<T: DataChannel + ?Sized> TerminalDataChannel for T {
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        DataChannel::send(self, data).await
    }
    async fn try_send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        DataChannel::try_send(self, data).await
    }
    async fn poll(&self) -> Option<DataChannelEvent> {
        DataChannel::poll(self).await
    }
    async fn close(&self) -> webrtc::error::Result<()> {
        DataChannel::close(self).await
    }
}

fn spawn_terminal_dc_writer<C: TerminalDataChannel + ?Sized + 'static>(
    channel: std::sync::Arc<C>,
    timeout: Duration,
) -> (
    tokio::sync::mpsc::Sender<Vec<u8>>,
    tokio::sync::mpsc::Receiver<()>,
    tokio::task::JoinHandle<()>,
) {
    let (outbound_tx, mut outbound_rx) =
        tokio::sync::mpsc::channel::<Vec<u8>>(TERMINAL_DC_QUEUE_CAPACITY);
    let (writer_done_tx, writer_done_rx) = tokio::sync::mpsc::channel::<()>(1);
    let writer_pump = tokio::spawn(async move {
        let max_chunk =
            cognia_companion_connectivity::signaling::relay_mux::RELAY_MUX_MAX_CHUNK_BYTES;
        while let Some(first) = outbound_rx.recv().await {
            let mut batch = vec![first];
            while batch.len() < 32 {
                match outbound_rx.try_recv() {
                    Ok(next) => batch.push(next),
                    Err(_) => break,
                }
            }
            let frames = if batch.len() > 1 {
                coalesce_stdout_frames(batch, max_chunk)
            } else {
                batch
            };
            let mut failed = false;
            for bytes in frames {
                let send = channel.send(bytes::BytesMut::from(bytes.as_slice()));
                match tokio::time::timeout(timeout, send).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => {
                        log::warn!("terminal data channel send failed: {error}");
                        failed = true;
                        break;
                    }
                    Err(_) => {
                        log::warn!("terminal data channel send timed out");
                        failed = true;
                        break;
                    }
                }
            }
            if failed {
                break;
            }
        }
        close_terminal_data_channel(channel.as_ref()).await;
        let _ = writer_done_tx.try_send(());
    });
    (outbound_tx, writer_done_rx, writer_pump)
}

fn spawn_terminal_dc_event_pump<C: TerminalDataChannel + ?Sized + 'static>(
    channel: std::sync::Arc<C>,
    capacity: usize,
) -> (
    tokio::sync::mpsc::Receiver<DataChannelEvent>,
    tokio::task::JoinHandle<()>,
) {
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(capacity);
    let event_pump = tokio::spawn(async move {
        while let Some(event) = channel.poll().await {
            if event_tx.try_send(event).is_err() {
                log::warn!("terminal data channel event queue overflowed; closing attachment");
                close_terminal_data_channel(channel.as_ref()).await;
                break;
            }
        }
    });
    (event_rx, event_pump)
}

async fn close_terminal_data_channel<C: TerminalDataChannel + ?Sized>(channel: &C) {
    if tokio::time::timeout(TERMINAL_DC_CLOSE_TIMEOUT, channel.close())
        .await
        .is_err()
    {
        log::warn!("terminal data channel close timed out");
    }
}

/// Wait, bounded, for the stack to report the close this side started.
///
/// webrtc-rs removes a channel's event sender when its handle is dropped. A
/// handle dropped before the close event arrives makes the driver log
/// `ERROR Failed to get data_channel: <handle> for event`, which reads like a
/// lost channel and sent a previous investigation after the wrong cause.
async fn await_terminal_close_event(events: &mut tokio::sync::mpsc::Receiver<DataChannelEvent>) {
    let _ = tokio::time::timeout(TERMINAL_DC_CLOSE_TIMEOUT, async {
        while let Some(event) = events.recv().await {
            if matches!(event, DataChannelEvent::OnClose) {
                break;
            }
        }
    })
    .await;
}

/// [`await_terminal_close_event`] for a channel nobody else polls yet.
async fn await_terminal_channel_close<C: TerminalDataChannel + ?Sized>(channel: &C) {
    let _ = tokio::time::timeout(TERMINAL_DC_CLOSE_TIMEOUT, async {
        while let Some(event) = channel.poll().await {
            if matches!(event, DataChannelEvent::OnClose) {
                break;
            }
        }
    })
    .await;
}

/// Refuse a terminal channel: protocol error frame, close, then wait for the
/// close event. Only the terminal stream is reset; the main
/// `cognia.signaling` channel is a separate SCTP stream and is unaffected.
async fn refuse_terminal_data_channel<C: TerminalDataChannel + ?Sized>(
    channel: &C,
    tag: &DataChannelTag,
    code: TerminalErrorCode,
    message: &str,
) {
    log::info!("terminal data channel refused ({tag}): {code:?}: {message}");
    let _ = send_datachannel_protocol_error(channel, code, message).await;
    close_terminal_data_channel(channel).await;
    await_terminal_channel_close(channel).await;
}

async fn proxy_terminal_socket(
    mut socket: WebSocket,
    device_id: String,
    state: SharedState,
    origin: Option<String>,
) {
    // Subscribe BEFORE checking live origin & connecting to the terminal host
    // so an origin removal during upgrade cannot be missed (B08).
    let mut closures = super::standing::authority().closures();
    if !super::web_origin::allows_live_origin(origin.as_deref()) {
        let _ = send_protocol_error(
            &mut socket,
            TerminalErrorCode::PermissionDenied,
            "browser origin was removed from Browser Access",
        )
        .await;
        return;
    }
    let Some(access) = terminal_remote_client_access(&device_id).await else {
        let _ = send_protocol_error(
            &mut socket,
            TerminalErrorCode::PermissionDenied,
            "remote terminal permission was revoked",
        )
        .await;
        return;
    };
    let client_id = format!("companion:{device_id}");
    let mut gate = TerminalGate::new(access, client_id.clone());
    let identity = ClientIdentity::remote(client_id, device_id.clone(), true);
    let resource_dir = state
        .renderer
        .as_ref()
        .and_then(|renderer| renderer.resource_dir());
    let host_stream = match cognia_terminal::host_client::connect_terminal_host_client(
        resource_dir.as_deref(),
        identity,
    )
    .await
    {
        Ok(stream) => stream,
        Err(message) => {
            let _ =
                send_protocol_error(&mut socket, TerminalErrorCode::HostOffline, &message).await;
            return;
        }
    };
    if !super::web_origin::allows_live_origin(origin.as_deref()) {
        let _ = send_protocol_error(
            &mut socket,
            TerminalErrorCode::PermissionDenied,
            "browser origin was removed from Browser Access",
        )
        .await;
        return;
    }
    let (mut host_reader, mut host_writer) = tokio::io::split(host_stream);
    let mut authorization_check = tokio::time::interval(Duration::from_secs(1));
    authorization_check.tick().await;
    let mut heartbeat = super::ws_common::WsHeartbeat::canonical();
    let mut closures_open = origin.is_some();

    loop {
        tokio::select! {
            ping = heartbeat.next_tick() => {
                match ping {
                    Ok(frame) => {
                        if socket.send(frame).await.is_err() {
                            break;
                        }
                    }
                    Err(()) => {
                        let _ = socket.send(super::ws_common::close_message(1001, "idle_timeout")).await;
                        break;
                    }
                }
            }
            closure = closures.recv(), if closures_open => {
                if matches!(closure, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    closures_open = false;
                } else if super::web_origin::origin_closure_triggered(closure, origin.as_deref()) {
                    let _ = send_protocol_error(
                        &mut socket,
                        TerminalErrorCode::PermissionDenied,
                        "browser origin was removed from Browser Access",
                    ).await;
                    break;
                }
            }
            _ = authorization_check.tick() => {
                if !super::web_origin::allows_live_origin(origin.as_deref()) {
                    let _ = send_protocol_error(
                        &mut socket,
                        TerminalErrorCode::PermissionDenied,
                        "browser origin was removed from Browser Access",
                    ).await;
                    break;
                }
                let (to_host, ended) = match gate.refresh(terminal_remote_client_access(&device_id).await) {
                    Refresh::Continue { to_host } => (to_host, false),
                    Refresh::Close { to_host } => (to_host, true),
                };
                for frame in to_host {
                    if write_frame(&mut host_writer, &frame).await.is_err() {
                        break;
                    }
                }
                if ended {
                    let _ = send_protocol_error(
                        &mut socket,
                        TerminalErrorCode::PermissionDenied,
                        "remote terminal permission was revoked",
                    ).await;
                    break;
                }
            }
            host_frame = read_frame(&mut host_reader) => {
                match host_frame {
                    Ok(Some(frame)) => {
                        let outbound = gate.outbound(frame);
                        for frame in outbound.to_host {
                            if write_frame(&mut host_writer, &frame).await.is_err() {
                                break;
                            }
                        }
                        let Some(frame) = outbound.to_device else { continue };
                        let bytes = match frame.encode() {
                            Ok(bytes) => bytes,
                            Err(error) => {
                                let _ = send_protocol_error(
                                    &mut socket,
                                    TerminalErrorCode::InvalidRequest,
                                    &error.to_string(),
                                ).await;
                                break;
                            }
                        };
                        if socket.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        let _ = send_protocol_error(
                            &mut socket,
                            TerminalErrorCode::HostOffline,
                            &error,
                        ).await;
                        break;
                    }
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Binary(bytes))) => {
                        heartbeat.note_activity();
                        let frame = match TerminalFrame::decode(&bytes) {
                            Ok(frame) => frame,
                            Err(error) => {
                                let _ = send_protocol_error(
                                    &mut socket,
                                    TerminalErrorCode::InvalidRequest,
                                    &error.to_string(),
                                ).await;
                                break;
                            }
                        };
                        match gate.inbound(frame) {
                            Inbound::ToHost(frame) => {
                                if write_frame(&mut host_writer, &frame).await.is_err() {
                                    break;
                                }
                            }
                            Inbound::ToDevice(refusal) => {
                                let Ok(bytes) = refusal.encode() else { break };
                                if socket.send(Message::Binary(bytes.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(bytes))) => {
                        heartbeat.note_activity();
                        if socket.send(Message::Pong(bytes)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        heartbeat.note_activity();
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(Message::Text(_))) => {
                        let _ = send_protocol_error(
                            &mut socket,
                            TerminalErrorCode::InvalidRequest,
                            "terminal WebSocket accepts binary protocol frames only",
                        ).await;
                        break;
                    }
                }
            }
        }
    }
}

/// What the device may reach now: nothing while the host's remote access is
/// off, everything with `terminal.open`, else the sessions shared with it.
async fn terminal_remote_client_access(device_id: &str) -> Option<TerminalAccess> {
    if !cognia_terminal::terminal_host_service::terminal_remote_access_enabled().await {
        return None;
    }
    let store = super::security_store::security_store()?;
    let tenant_id = store.active_device_tenant(device_id).ok()??;
    terminal_access(&store, &tenant_id, device_id, unix_time_secs())
}

/// Authenticated WAN adapter for the durable terminal host. Signaling binds
/// the peer to `device_id`; a terminal grant, device-wide or for one session,
/// remains mandatory and is rechecked while the attachment is live.
pub(crate) async fn proxy_terminal_datachannel(
    channel: std::sync::Arc<dyn DataChannel>,
    tag: DataChannelTag,
    device_id: String,
    state: SharedState,
) {
    proxy_terminal_channel_impl(channel, tag, device_id, state).await;
}

/// Bridge a Signaling Relay multiplexed `cognia.terminal` stream (D2.1) into
/// the exact same terminal-host proxy pipeline as a WebRTC DataChannel.
pub(crate) async fn proxy_terminal_relay_mux(
    stream: std::sync::Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>,
    device_id: String,
    state: SharedState,
) {
    let tag = DataChannelTag {
        label: "cognia.terminal".to_string(),
        stream_id: u16::try_from(stream.stream_id).ok(),
        handle: usize::try_from(stream.stream_id).unwrap_or(0),
    };
    let adapter = std::sync::Arc::new(RelayMuxTerminalChannel::new(stream));
    proxy_terminal_channel_impl(adapter, tag, device_id, state).await;
}

/// Header length of a `CGTH` [`TerminalFrame`] (`cognia_terminal::protocol::FRAME_HEADER_BYTES`).
const TERMINAL_FRAME_HEADER_BYTES: usize = 35;

/// Split an oversized `Stdout`/`Stdin` [`TerminalFrame`] so every encoded wire
/// frame fits inside `max_wire_bytes` (e.g. `RELAY_MUX_MAX_CHUNK_BYTES`). This
/// prevents `RelayMuxStream::send` from slicing a single `TerminalFrame` across
/// two client `onmessage` events (which trips `terminal frame payload is truncated`).
fn split_terminal_frame_bytes(data: &[u8], max_wire_bytes: usize) -> Vec<Vec<u8>> {
    if data.len() <= max_wire_bytes || max_wire_bytes <= TERMINAL_FRAME_HEADER_BYTES {
        return vec![data.to_vec()];
    }
    let Ok(frame) = TerminalFrame::decode(data) else {
        return vec![data.to_vec()];
    };
    if !matches!(
        frame.kind,
        cognia_terminal::protocol::FrameKind::Stdout | cognia_terminal::protocol::FrameKind::Stdin
    ) {
        return vec![data.to_vec()];
    }
    let max_payload = max_wire_bytes - TERMINAL_FRAME_HEADER_BYTES;
    let total = frame.payload.len();
    if total <= max_payload {
        return vec![data.to_vec()];
    }
    let mut out = Vec::with_capacity(total.div_ceil(max_payload));
    let mut offset = 0;
    while offset < total {
        let end = (offset + max_payload).min(total);
        let is_last = end == total;
        let piece = TerminalFrame {
            kind: frame.kind,
            flags: if is_last {
                frame.flags
            } else {
                cognia_terminal::protocol::FrameFlags::NONE
            },
            session_id: frame.session_id,
            sequence: frame.sequence,
            payload: frame.payload[offset..end].to_vec(),
        };
        if let Ok(encoded) = piece.encode() {
            out.push(encoded);
        }
        offset = end;
    }
    out
}

/// Coalesce consecutive same-`session_id` `Stdout` frames bounded by
/// `max_wire_bytes`, flushing immediately on any non-`Stdout` frame (such as
/// OSC 633 `Integration` or control frames) to preserve exact stream ordering.
fn coalesce_stdout_frames(frames: Vec<Vec<u8>>, max_wire_bytes: usize) -> Vec<Vec<u8>> {
    if frames.len() <= 1 || max_wire_bytes <= TERMINAL_FRAME_HEADER_BYTES {
        return frames
            .into_iter()
            .flat_map(|f| split_terminal_frame_bytes(&f, max_wire_bytes))
            .collect();
    }
    let max_payload = max_wire_bytes - TERMINAL_FRAME_HEADER_BYTES;
    let mut out: Vec<Vec<u8>> = Vec::with_capacity(frames.len());
    let mut acc: Option<TerminalFrame> = None;

    let flush_acc = |acc: &mut Option<TerminalFrame>, out: &mut Vec<Vec<u8>>| {
        if let Some(merged) = acc.take() {
            if let Ok(encoded) = merged.encode() {
                out.extend(split_terminal_frame_bytes(&encoded, max_wire_bytes));
            }
        }
    };

    for raw in frames {
        let Ok(decoded) = TerminalFrame::decode(&raw) else {
            flush_acc(&mut acc, &mut out);
            out.push(raw);
            continue;
        };
        if decoded.kind != cognia_terminal::protocol::FrameKind::Stdout {
            flush_acc(&mut acc, &mut out);
            out.extend(split_terminal_frame_bytes(&raw, max_wire_bytes));
            continue;
        }
        if let Some(current) = acc.as_mut() {
            if current.session_id == decoded.session_id
                && current.payload.len() + decoded.payload.len() <= max_payload
            {
                current.payload.extend_from_slice(&decoded.payload);
                current.sequence = decoded.sequence;
                current.flags = decoded.flags;
                continue;
            }
            flush_acc(&mut acc, &mut out);
        }
        if decoded.payload.len() <= max_payload {
            acc = Some(decoded);
        } else {
            out.extend(split_terminal_frame_bytes(&raw, max_wire_bytes));
        }
    }
    flush_acc(&mut acc, &mut out);
    out
}

struct RelayMuxTerminalChannel {
    stream: std::sync::Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>,
    closed_emitted: std::sync::atomic::AtomicBool,
}

impl RelayMuxTerminalChannel {
    fn new(
        stream: std::sync::Arc<cognia_companion_connectivity::signaling::relay_mux::RelayMuxStream>,
    ) -> Self {
        Self {
            stream,
            closed_emitted: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

#[async_trait::async_trait]
impl TerminalDataChannel for RelayMuxTerminalChannel {
    async fn send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        let max_chunk = self.stream.max_chunk_bytes();
        for piece in split_terminal_frame_bytes(&data, max_chunk) {
            self.stream
                .send(&piece, false, TERMINAL_DC_SEND_TIMEOUT)
                .await
                .map_err(|error| webrtc::error::Error::Other(error.to_string()))?;
        }
        Ok(())
    }
    async fn try_send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
        self.send(data).await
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

async fn proxy_terminal_channel_impl<C: TerminalDataChannel + ?Sized + 'static>(
    channel: std::sync::Arc<C>,
    tag: DataChannelTag,
    device_id: String,
    state: SharedState,
) {
    let Some(access) = terminal_remote_client_access(&device_id).await else {
        refuse_terminal_data_channel(
            channel.as_ref(),
            &tag,
            TerminalErrorCode::PermissionDenied,
            "remote terminal permission is required",
        )
        .await;
        return;
    };

    let client_id = format!("companion:{device_id}");
    let mut gate = TerminalGate::new(access, client_id.clone());
    let identity = ClientIdentity::remote(client_id, device_id.clone(), true);
    let resource_dir = state
        .renderer
        .as_ref()
        .and_then(|renderer| renderer.resource_dir());
    let host_stream = match cognia_terminal::host_client::connect_terminal_host_client(
        resource_dir.as_deref(),
        identity,
    )
    .await
    {
        Ok(stream) => stream,
        Err(message) => {
            refuse_terminal_data_channel(
                channel.as_ref(),
                &tag,
                TerminalErrorCode::HostOffline,
                &message,
            )
            .await;
            return;
        }
    };
    log::info!("terminal data channel attached to the terminal host ({tag})");
    let (mut host_reader, mut host_writer) = tokio::io::split(host_stream);
    let (mut event_rx, event_pump) =
        spawn_terminal_dc_event_pump(std::sync::Arc::clone(&channel), TERMINAL_DC_QUEUE_CAPACITY);
    let (outbound_tx, mut writer_done_rx, writer_pump) =
        spawn_terminal_dc_writer(std::sync::Arc::clone(&channel), TERMINAL_DC_SEND_TIMEOUT);
    let (host_inbound_tx, mut host_inbound_rx) =
        tokio::sync::mpsc::channel::<TerminalFrame>(TERMINAL_DC_QUEUE_CAPACITY);
    let (host_writer_done_tx, mut host_writer_done_rx) = tokio::sync::mpsc::channel::<()>(1);
    let host_writer_pump = tokio::spawn(async move {
        while let Some(frame) = host_inbound_rx.recv().await {
            if write_frame(&mut host_writer, &frame).await.is_err() {
                break;
            }
        }
        let _ = host_writer_done_tx.try_send(());
    });
    let mut authorization_check = tokio::time::interval(Duration::from_secs(1));
    authorization_check.tick().await;
    loop {
        tokio::select! {
            _ = authorization_check.tick() => {
                let (to_host, ended) = match gate.refresh(terminal_remote_client_access(&device_id).await) {
                    Refresh::Continue { to_host } => (to_host, false),
                    Refresh::Close { to_host } => (to_host, true),
                };
                for frame in to_host {
                    if host_inbound_tx.try_send(frame).is_err() {
                        break;
                    }
                }
                if ended {
                    let _ = send_datachannel_protocol_error(
                        channel.as_ref(),
                        TerminalErrorCode::PermissionDenied,
                        "remote terminal permission was revoked",
                    ).await;
                    break;
                }
            }
            host_frame = read_frame(&mut host_reader) => {
                match host_frame {
                    Ok(Some(frame)) => {
                        let outbound = gate.outbound(frame);
                        for frame in outbound.to_host {
                            if host_inbound_tx.try_send(frame).is_err() {
                                break;
                            }
                        }
                        let Some(frame) = outbound.to_device else { continue };
                        match frame.encode() {
                            Ok(bytes) => {
                                if outbound_tx.try_send(bytes).is_err() {
                                    log::warn!(
                                        "terminal data channel outbound queue overflowed; closing attachment"
                                    );
                                    break;
                                }
                            }
                            Err(error) => {
                                let _ = send_datachannel_protocol_error(
                                    channel.as_ref(),
                                    TerminalErrorCode::InvalidRequest,
                                    &error.to_string(),
                                ).await;
                                break;
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        let _ = send_datachannel_protocol_error(
                            channel.as_ref(),
                            TerminalErrorCode::HostOffline,
                            &error,
                        ).await;
                        break;
                    }
                }
            }
            writer_done = writer_done_rx.recv() => {
                if writer_done.is_some() {
                    break;
                }
            }
            host_writer_done = host_writer_done_rx.recv() => {
                if host_writer_done.is_some() {
                    break;
                }
            }
            incoming = event_rx.recv() => {
                match incoming {
                    Some(DataChannelEvent::OnMessage(message)) if !message.is_string => {
                        let bytes = message.data.to_vec();
                        let frame = match TerminalFrame::decode(&bytes) {
                            Ok(frame) => frame,
                            Err(error) => {
                                let _ = send_datachannel_protocol_error(
                                    channel.as_ref(),
                                    TerminalErrorCode::InvalidRequest,
                                    &error.to_string(),
                                ).await;
                                break;
                            }
                        };
                        match gate.inbound(frame) {
                            Inbound::ToHost(frame) => {
                                if host_inbound_tx.try_send(frame).is_err() {
                                    log::warn!(
                                        "terminal host inbound queue overflowed; closing attachment"
                                    );
                                    break;
                                }
                            }
                            Inbound::ToDevice(refusal) => {
                                let sent = refusal.encode().is_ok_and(|bytes| {
                                    outbound_tx.try_send(bytes).is_ok()
                                });
                                if !sent {
                                    break;
                                }
                            }
                        }
                    }
                    Some(DataChannelEvent::OnMessage(_)) => {
                        let _ = send_datachannel_protocol_error(
                            channel.as_ref(),
                            TerminalErrorCode::InvalidRequest,
                            "terminal data channel accepts binary protocol frames only",
                        ).await;
                        break;
                    }
                    Some(DataChannelEvent::OnClose) | None => break,
                    Some(DataChannelEvent::OnError) => {
                        log::warn!("terminal data channel reported an error");
                        break;
                    }
                    Some(
                        DataChannelEvent::OnOpen
                        | DataChannelEvent::OnClosing
                        | DataChannelEvent::OnBufferedAmountLow
                        | DataChannelEvent::OnBufferedAmountHigh,
                    ) => {}
                    // New informational events do not alter terminal framing.
                    Some(_) => {}
                }
            }
        }
    }
    drop(outbound_tx);
    drop(host_inbound_tx);
    log::info!("terminal data channel detached ({tag})");
    close_terminal_data_channel(channel.as_ref()).await;
    // The event pump still owns the poll side; let it hand over the close.
    await_terminal_close_event(&mut event_rx).await;
    event_pump.abort();
    writer_pump.abort();
    host_writer_pump.abort();
}

async fn send_datachannel_protocol_error<C: TerminalDataChannel + ?Sized>(
    channel: &C,
    code: TerminalErrorCode,
    message: &str,
) -> Result<(), String> {
    let payload = serde_json::to_vec(&serde_json::json!({ "code": code, "message": message }))
        .map_err(|error| error.to_string())?;
    let frame = TerminalFrame::command(FrameKind::Error, Uuid::nil(), 0, payload);
    let bytes = frame.encode().map_err(|error| error.to_string())?;
    tokio::time::timeout(
        TERMINAL_DC_SEND_TIMEOUT,
        channel.try_send(bytes::BytesMut::from(bytes.as_slice())),
    )
    .await
    .map_err(|_| "terminal data channel error send timed out".to_string())?
    .map_err(|error| error.to_string())
}

async fn send_protocol_error(
    socket: &mut WebSocket,
    code: TerminalErrorCode,
    message: &str,
) -> Result<(), String> {
    let payload = serde_json::to_vec(&serde_json::json!({ "code": code, "message": message }))
        .map_err(|error| error.to_string())?;
    let frame = TerminalFrame::command(FrameKind::Error, Uuid::nil(), 0, payload);
    let bytes = frame.encode().map_err(|error| error.to_string())?;
    socket
        .send(Message::Binary(bytes.into()))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct BlockedDataChannel {
        closed: AtomicBool,
        immediate_sends: std::sync::Mutex<Vec<Vec<u8>>>,
        events: tokio::sync::Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<DataChannelEvent>>>,
    }

    impl Default for BlockedDataChannel {
        fn default() -> Self {
            Self {
                closed: AtomicBool::new(false),
                immediate_sends: std::sync::Mutex::new(Vec::new()),
                events: tokio::sync::Mutex::new(None),
            }
        }
    }

    impl BlockedDataChannel {
        fn with_events(events: tokio::sync::mpsc::UnboundedReceiver<DataChannelEvent>) -> Self {
            Self {
                events: tokio::sync::Mutex::new(Some(events)),
                ..Self::default()
            }
        }
    }

    #[async_trait::async_trait]
    impl TerminalDataChannel for BlockedDataChannel {
        async fn send(&self, _data: bytes::BytesMut) -> webrtc::error::Result<()> {
            std::future::pending().await
        }
        async fn try_send(&self, data: bytes::BytesMut) -> webrtc::error::Result<()> {
            self.immediate_sends.lock().unwrap().push(data.to_vec());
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

    #[test]
    fn canonical_terminal_query_requires_a_ticket() {
        let query: TerminalSocketQuery = serde_urlencoded::from_str("ticket=single-use").unwrap();
        assert_eq!(query.ticket, "single-use");
        assert!(serde_urlencoded::from_str::<TerminalSocketQuery>("").is_err());
    }

    #[tokio::test]
    async fn blocked_terminal_send_times_out_and_closes_attachment() {
        let channel = std::sync::Arc::new(BlockedDataChannel::default());
        let (tx, mut done_rx, writer) =
            spawn_terminal_dc_writer(channel.clone(), Duration::from_millis(20));
        tx.send(vec![1, 2, 3]).await.unwrap();

        tokio::time::timeout(Duration::from_secs(1), done_rx.recv())
            .await
            .expect("writer must terminate after its send deadline")
            .expect("writer completion signal");
        writer.await.unwrap();
        assert!(channel.closed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn protocol_errors_use_the_nonblocking_send_path() {
        let channel = BlockedDataChannel::default();

        send_datachannel_protocol_error(&channel, TerminalErrorCode::PermissionDenied, "revoked")
            .await
            .unwrap();

        let sends = channel.immediate_sends.lock().unwrap();
        assert_eq!(sends.len(), 1);
        let frame = TerminalFrame::decode(&sends[0]).unwrap();
        assert_eq!(frame.kind, FrameKind::Error);
    }

    fn terminal_tag() -> DataChannelTag {
        DataChannelTag {
            label: "cognia.terminal".into(),
            stream_id: Some(3),
            handle: 1,
        }
    }

    #[tokio::test]
    async fn refusing_a_terminal_channel_sends_the_error_closes_and_waits_for_the_close() {
        let (event_tx, event_rx) = tokio::sync::mpsc::unbounded_channel();
        let channel = BlockedDataChannel::with_events(event_rx);
        // The stack reports the close the refusal started; anything before it
        // is skipped.
        event_tx.send(DataChannelEvent::OnClosing).unwrap();
        event_tx.send(DataChannelEvent::OnClose).unwrap();

        tokio::time::timeout(
            Duration::from_secs(1),
            refuse_terminal_data_channel(
                &channel,
                &terminal_tag(),
                TerminalErrorCode::HostOffline,
                "terminal host is not running",
            ),
        )
        .await
        .expect("a reported close must end the refusal promptly");

        assert!(channel.closed.load(Ordering::SeqCst));
        let sends = channel.immediate_sends.lock().unwrap();
        assert_eq!(sends.len(), 1);
        let frame = TerminalFrame::decode(&sends[0]).unwrap();
        assert_eq!(frame.kind, FrameKind::Error);
        let body: serde_json::Value = serde_json::from_slice(&frame.payload).unwrap();
        assert_eq!(body["code"], "host_offline");
    }

    #[tokio::test]
    async fn waiting_for_the_close_event_is_bounded() {
        // A stack that never reports the close must not hold the task.
        let (_event_tx, mut event_rx) = tokio::sync::mpsc::channel::<DataChannelEvent>(4);
        let started = std::time::Instant::now();
        tokio::time::timeout(
            TERMINAL_DC_CLOSE_TIMEOUT + Duration::from_secs(2),
            await_terminal_close_event(&mut event_rx),
        )
        .await
        .expect("the wait must give up on its own deadline");
        assert!(started.elapsed() >= TERMINAL_DC_CLOSE_TIMEOUT);
    }

    #[tokio::test]
    async fn waiting_for_the_close_event_stops_when_the_events_end() {
        let (event_tx, mut event_rx) = tokio::sync::mpsc::channel::<DataChannelEvent>(4);
        event_tx
            .send(DataChannelEvent::OnBufferedAmountLow)
            .await
            .unwrap();
        drop(event_tx);
        tokio::time::timeout(
            Duration::from_secs(1),
            await_terminal_close_event(&mut event_rx),
        )
        .await
        .expect("a finished event stream ends the wait");
    }

    #[tokio::test]
    async fn event_queue_overflow_closes_the_attachment() {
        let (event_tx, event_rx) = tokio::sync::mpsc::unbounded_channel();
        event_tx.send(DataChannelEvent::OnOpen).unwrap();
        event_tx
            .send(DataChannelEvent::OnBufferedAmountHigh)
            .unwrap();
        drop(event_tx);
        let channel = std::sync::Arc::new(BlockedDataChannel::with_events(event_rx));
        let (_events, pump) = spawn_terminal_dc_event_pump(channel.clone(), 1);

        tokio::time::timeout(Duration::from_secs(1), pump)
            .await
            .expect("event pump must fail closed on overflow")
            .expect("event pump join");
        assert!(channel.closed.load(Ordering::SeqCst));
    }

    #[test]
    fn splits_oversized_stdout_terminal_frames_to_relay_mux_chunk_ceiling() {
        let session_id = uuid::Uuid::new_v4();
        let big = TerminalFrame::command(
            cognia_terminal::protocol::FrameKind::Stdout,
            session_id,
            42,
            vec![b'A'; 40_000],
        );
        let encoded = big.encode().unwrap();
        let pieces = split_terminal_frame_bytes(&encoded, 16 * 1024);
        assert_eq!(pieces.len(), 3);
        let mut reassembled = Vec::new();
        for (idx, piece) in pieces.iter().enumerate() {
            assert!(piece.len() <= 16 * 1024);
            let decoded = TerminalFrame::decode(piece).unwrap();
            assert_eq!(decoded.session_id, session_id);
            assert_eq!(decoded.sequence, 42);
            assert_eq!(
                decoded.flags == cognia_terminal::protocol::FrameFlags::END_OF_MESSAGE,
                idx + 1 == pieces.len()
            );
            reassembled.extend_from_slice(&decoded.payload);
        }
        assert_eq!(reassembled.len(), 40_000);
    }

    #[test]
    fn coalesces_same_session_stdout_and_flushes_around_integration_boundaries() {
        let s1 = uuid::Uuid::new_v4();
        let s2 = uuid::Uuid::new_v4();
        let f1 = TerminalFrame::command(cognia_terminal::protocol::FrameKind::Stdout, s1, 1, b"hello ".to_vec()).encode().unwrap();
        let f2 = TerminalFrame::command(cognia_terminal::protocol::FrameKind::Stdout, s1, 2, b"world".to_vec()).encode().unwrap();
        let osc = TerminalFrame::command(cognia_terminal::protocol::FrameKind::Integration, s1, 3, b"{}".to_vec()).encode().unwrap();
        let f3 = TerminalFrame::command(cognia_terminal::protocol::FrameKind::Stdout, s2, 4, b"other".to_vec()).encode().unwrap();

        let merged = coalesce_stdout_frames(vec![f1, f2, osc, f3], 16 * 1024);
        assert_eq!(merged.len(), 3);
        let d0 = TerminalFrame::decode(&merged[0]).unwrap();
        assert_eq!(d0.kind, cognia_terminal::protocol::FrameKind::Stdout);
        assert_eq!(d0.payload, b"hello world");
        assert_eq!(d0.sequence, 2);
        let d1 = TerminalFrame::decode(&merged[1]).unwrap();
        assert_eq!(d1.kind, cognia_terminal::protocol::FrameKind::Integration);
        let d2 = TerminalFrame::decode(&merged[2]).unwrap();
        assert_eq!(d2.session_id, s2);
        assert_eq!(d2.payload, b"other");
    }
}
