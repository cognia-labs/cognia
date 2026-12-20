//! The bridge for one viewer session (ADR-0234 §4).
//!
//! A viewer reaches it one of two ways, chosen by who opened the session:
//!
//! * [`Attachment::Loopback`], the desktop's own renderer: a `127.0.0.1:0`
//!   listener with a 256-bit ticket in the path. The first upgrade carrying the
//!   ticket from an app origin is the only one ever accepted; the listener is
//!   dropped right after.
//! * [`Attachment::Remote`], a paired device: no listener at all. The
//!   Companion transport authenticates the device, then hands the bridge the
//!   viewer's byte stream through [`AttachHandle::attach`], once.
//!
//! Either way an unused bridge expires after the ticket TTL. Once a viewer is
//! there the Host dials the pinned address, runs the handshake adapter (VNC
//! authenticates here; `none` pipes raw bytes) and forwards bytes both ways
//! until either side ends or the session is closed.
//!
//! Everything runs in one owned task: dropping or closing the [`Bridge`] ends
//! the listener, the viewer stream and the server connection together.

use crate::{
    error::{RemoteDesktopError, Result},
    rfb,
    target::Adapter,
};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream},
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch},
    task::JoinHandle,
};
use tokio_tungstenite::{
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        http::{HeaderValue, StatusCode},
        protocol::WebSocketConfig,
        Message,
    },
    WebSocketStream,
};

pub const TICKET_TTL: Duration = Duration::from_secs(30);
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_UPGRADE_ATTEMPTS: u32 = 16;
const PIPE_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum BridgeState {
    /// Listening for the viewer's upgrade.
    Waiting,
    /// The viewer connected; the Host is dialing and authenticating.
    Connecting,
    Connected,
    Closed,
    Failed(RemoteDesktopError),
}

impl BridgeState {
    pub fn is_terminal(&self) -> bool {
        matches!(self, BridgeState::Closed | BridgeState::Failed(_))
    }
}

pub struct FramesTarget {
    pub hub: Arc<crate::frames::FrameHub>,
    pub target_id: String,
    pub source: Arc<dyn crate::frames::FrameSource>,
    pub input: Option<crate::frames::NativeInputLease>,
    pub principal: String,
}

enum Upstream {
    Tcp(BridgeTarget),
    Frames(FramesTarget),
}

pub struct BridgeTarget {
    pub addr: SocketAddr,
    pub adapter: Adapter,
    pub password: Option<String>,
    /// When true, enforce read-only isolation in the proxy layer regardless of
    /// upstream VNC authentication or view-password policy.
    pub read_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attachment {
    /// The desktop renderer connects to a ticketed loopback WebSocket.
    Loopback,
    /// A Companion transport hands over an authenticated byte stream.
    Remote,
}

/// A viewer's byte stream as a transport adapter delivers it: an in-memory
/// pipe the adapter pumps from its WebSocket or datachannel. The bridge never
/// sees transport types.
pub trait ViewerIo: AsyncRead + AsyncWrite + Send + Unpin + 'static {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> ViewerIo for T {}
pub type ViewerStream = Box<dyn ViewerIo>;

/// The one-shot slot a remote viewer is delivered through. Cloneable so the
/// broker can keep it while the session's watcher owns the bridge.
#[derive(Clone)]
pub struct AttachHandle(Arc<Mutex<Option<oneshot::Sender<ViewerStream>>>>);

impl AttachHandle {
    /// Deliver the viewer. Refused when the bridge is loopback, already has a
    /// viewer, or has ended.
    pub fn attach(&self, stream: ViewerStream) -> Result<()> {
        let sender = self
            .0
            .lock()
            .take()
            .ok_or_else(|| RemoteDesktopError::new("remote_desktop_session_attached"))?;
        sender
            .send(stream)
            .map_err(|_| RemoteDesktopError::new("remote_desktop_session_not_found"))
    }
}

pub struct Bridge {
    /// Loopback only: the WebSocket URL carrying the one-shot ticket.
    pub url: Option<String>,
    attach: AttachHandle,
    state: watch::Receiver<BridgeState>,
    close: watch::Sender<bool>,
    task: JoinHandle<()>,
    native_release: Option<watch::Receiver<Option<Result<()>>>>,
}

/// Where the viewer will come from, once.
enum ViewerSource {
    Listener { listener: TcpListener, ticket: String },
    Remote(oneshot::Receiver<ViewerStream>),
}

impl Bridge {
    pub async fn start(target: BridgeTarget, attachment: Attachment, ticket_ttl: Duration) -> Result<Bridge> {
        if target.adapter == Adapter::CogniaFrames {
            return Err(crate::frames::invalid());
        }
        if target.read_only && target.adapter != Adapter::Vnc {
            return Err(RemoteDesktopError::new("remote_desktop_binding_cannot_be_read_only"));
        }
        Self::start_upstream(Upstream::Tcp(target), attachment, ticket_ttl).await
    }

    pub async fn start_frames(
        target: FramesTarget,
        attachment: Attachment,
        ticket_ttl: Duration,
    ) -> Result<Bridge> {
        Self::start_upstream(Upstream::Frames(target), attachment, ticket_ttl).await
    }

    async fn start_upstream(
        target: Upstream,
        attachment: Attachment,
        ticket_ttl: Duration,
    ) -> Result<Bridge> {
        let native_release = match &target {
            Upstream::Frames(target) => target.input.as_ref().map(|input| input.released.clone()),
            _ => None,
        };
        let (url, source, attach) = match attachment {
            Attachment::Loopback => {
                let listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|_| RemoteDesktopError::new("remote_desktop_bridge_unavailable"))?;
                let port = listener
                    .local_addr()
                    .map_err(|_| RemoteDesktopError::new("remote_desktop_bridge_unavailable"))?
                    .port();
                let ticket = new_ticket();
                let url = format!("ws://127.0.0.1:{port}/rd/{ticket}");
                (
                    Some(url),
                    ViewerSource::Listener { listener, ticket },
                    AttachHandle(Arc::new(Mutex::new(None))),
                )
            }
            Attachment::Remote => {
                let (sender, receiver) = oneshot::channel();
                (
                    None,
                    ViewerSource::Remote(receiver),
                    AttachHandle(Arc::new(Mutex::new(Some(sender)))),
                )
            }
        };
        let (state_tx, state) = watch::channel(BridgeState::Waiting);
        let (close, close_rx) = watch::channel(false);
        let task = tokio::spawn(run(source, target, ticket_ttl, state_tx, close_rx));
        Ok(Bridge {
            url,
            attach,
            state,
            close,
            task,
            native_release,
        })
    }

    pub fn attach_handle(&self) -> AttachHandle {
        self.attach.clone()
    }
    pub(crate) fn native_release(&self) -> Option<watch::Receiver<Option<Result<()>>>> {
        self.native_release.clone()
    }

    pub fn state(&self) -> BridgeState {
        self.state.borrow().clone()
    }

    /// Resolve once the bridge reaches a terminal state.
    pub async fn finished(&mut self) -> BridgeState {
        loop {
            let current = self.state.borrow().clone();
            if current.is_terminal() {
                return current;
            }
            if self.state.changed().await.is_err() {
                return self.state.borrow().clone();
            }
        }
    }

    /// Close from the Host side (session closed, lease lost, target changed).
    pub fn close(&self) {
        let _ = self.close.send(true);
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.close.send(true);
        self.task.abort();
    }
}

/// 2 × UUIDv4 = 244 random bits from the OS generator.
fn new_ticket() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The renderer's own origins: the packaged Tauri scheme and loopback dev
/// servers. A page from anywhere else is refused even with a ticket.
pub fn origin_allowed(origin: Option<&str>) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    let host = rest.split(':').next().unwrap_or_default();
    matches!(scheme, "tauri" | "http" | "https")
        && matches!(host, "localhost" | "127.0.0.1" | "tauri.localhost")
        && !rest.contains('/')
}

fn refuse(status: StatusCode) -> ErrorResponse {
    let mut response = ErrorResponse::new(None);
    *response.status_mut() = status;
    response
}

async fn run(
    source: ViewerSource,
    target: Upstream,
    ticket_ttl: Duration,
    state: watch::Sender<BridgeState>,
    mut close: watch::Receiver<bool>,
) {
    let native_frames = matches!(&target, Upstream::Frames(_));
    let outcome = async {
        match source {
            ViewerSource::Listener { listener, ticket } => {
                let viewer = tokio::select! {
                    viewer = accept_viewer(&listener, &ticket, ticket_ttl) => viewer?,
                    _ = close.changed() => return Ok(()),
                };
                drop(listener);
                let _ = state.send(BridgeState::Connecting);
                let (local, pump_end) = tokio::io::duplex(PIPE_BYTES);
                tokio::select! {
                    result = relay_upstream(Box::new(local), target, &state) => result,
                    result = pump(viewer, pump_end, native_frames) => result,
                    _ = close.changed() => Ok(()),
                }
            }
            ViewerSource::Remote(receiver) => {
                let viewer = tokio::select! {
                    viewer = tokio::time::timeout(ticket_ttl, receiver) => match viewer {
                        Ok(Ok(viewer)) => viewer,
                        // The handle went with the bridge: nobody can attach.
                        Ok(Err(_)) => return Ok(()),
                        Err(_) => return Err(RemoteDesktopError::new("remote_desktop_ticket_expired")),
                    },
                    _ = close.changed() => return Ok(()),
                };
                let _ = state.send(BridgeState::Connecting);
                tokio::select! {
                    result = relay_upstream(viewer, target, &state) => result,
                    _ = close.changed() => Ok(()),
                }
            }
        }
    }
    .await;
    let _ = state.send(match outcome {
        Ok(()) => BridgeState::Closed,
        Err(error) => BridgeState::Failed(error),
    });
}

struct ViewerHandshake {
    expected_path: String,
}

impl tokio_tungstenite::tungstenite::handshake::server::Callback for ViewerHandshake {
    fn on_request(self, request: &Request, mut response: Response) -> std::result::Result<Response, ErrorResponse> {
            if !constant_time_eq(request.uri().path().as_bytes(), self.expected_path.as_bytes()) {
                return Err(refuse(StatusCode::NOT_FOUND));
            }
            let origin = request
                .headers()
                .get("origin")
                .map(|value| value.to_str().unwrap_or("\u{0}"));
            if !origin_allowed(origin) {
                return Err(refuse(StatusCode::FORBIDDEN));
            }
            let offers_binary = request
                .headers()
                .get_all("sec-websocket-protocol")
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|protocol| protocol.trim() == "binary");
            if offers_binary {
                response
                    .headers_mut()
                    .insert("sec-websocket-protocol", HeaderValue::from_static("binary"));
            }
            Ok(response)
    }
}

async fn accept_viewer(
    listener: &TcpListener,
    ticket: &str,
    ticket_ttl: Duration,
) -> Result<WebSocketStream<TcpStream>> {
    let expected = format!("/rd/{ticket}");
    let deadline = tokio::time::Instant::now() + ticket_ttl;
    for _ in 0..MAX_UPGRADE_ATTEMPTS {
        let (stream, peer) = tokio::time::timeout_at(deadline, listener.accept())
            .await
            .map_err(|_| RemoteDesktopError::new("remote_desktop_ticket_expired"))?
            .map_err(|_| RemoteDesktopError::new("remote_desktop_bridge_unavailable"))?;
        if !peer.ip().is_loopback() {
            continue;
        }
        let callback = ViewerHandshake { expected_path: expected.clone() };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME_BYTES))
            .max_frame_size(Some(MAX_FRAME_BYTES));
        let upgrade = tokio_tungstenite::accept_hdr_async_with_config(stream, callback, Some(config));
        match tokio::time::timeout_at(deadline, upgrade).await {
            Ok(Ok(viewer)) => return Ok(viewer),
            Ok(Err(_)) => continue,
            Err(_) => return Err(RemoteDesktopError::new("remote_desktop_ticket_expired")),
        }
    }
    Err(RemoteDesktopError::new("remote_desktop_ticket_expired"))
}

/// Dial, authenticate and forward between the viewer stream and the server.
/// End a session after 32 consecutive refusals; successful inputs reset it.
const MAX_CONSECUTIVE_INPUT_REFUSALS: usize = 32;
const INPUT_AUDIT_INTERVAL: Duration = Duration::from_secs(5);

struct InputRefusals<'a> {
    target: &'a str,
    principal: &'a str,
    fence: u64,
    count: u64,
    code: String,
    last: tokio::time::Instant,
}
impl<'a> InputRefusals<'a> {
    fn new(target: &'a str, principal: &'a str, fence: u64) -> Self {
        Self {
            target,
            principal,
            fence,
            count: 0,
            code: String::new(),
            last: tokio::time::Instant::now(),
        }
    }
    fn record(&mut self, code: &str) {
        self.count += 1;
        self.code = code.into();
        if self.last.elapsed() >= INPUT_AUDIT_INTERVAL {
            self.flush();
        }
    }
    fn flush(&mut self) {
        if self.count == 0 {
            return;
        }
        crate::audit::record_background(
            "remote_desktop.input",
            crate::frames::native_kind(self.target).unwrap_or("external"),
            self.target,
            self.principal,
            "deny",
            self.fence,
            serde_json::json!({"code": self.code, "count": self.count}),
        );
        self.count = 0;
        self.last = tokio::time::Instant::now();
    }
}
impl Drop for InputRefusals<'_> {
    fn drop(&mut self) {
        self.flush();
    }
}

async fn relay_upstream(
    viewer: ViewerStream,
    target: Upstream,
    state: &watch::Sender<BridgeState>,
) -> Result<()> {
    match target {
        Upstream::Tcp(target) => relay(viewer, target, state).await,
        Upstream::Frames(target) => {
            let mut frames = target.hub.subscribe(&target.target_id, target.source);
            let _ = state.send(BridgeState::Connected);
            let (mut reader, writer) = tokio::io::split(viewer);
            // Only complete records can interleave, even on a congested relay.
            let writer = tokio::sync::Mutex::new(writer);
            let inbound = async {
                if let Some(input) = &target.input {
                    let mut refusals =
                        InputRefusals::new(&target.target_id, &target.principal, input.fence);
                    let mut consecutive = 0;
                    loop {
                        let result = match crate::frames::read_input(&mut reader).await {
                            Ok(Some((sequence, message))) => {
                                let result = input.input(message).await;
                                target.hub.wake(&target.target_id);
                                if let Some(sequence) = sequence {
                                    let bytes = crate::frames::input_receipt(sequence, &result);
                                    if writer.lock().await.write_all(&bytes).await.is_err() {
                                        return Ok(());
                                    }
                                }
                                result
                            }
                            Ok(None) => return Ok(()),
                            Err(error) => Err(error),
                        };
                        if let Err(error) = result {
                            consecutive += 1;
                            refusals.record(&error.error.code);
                            if error.fatal || consecutive >= MAX_CONSECUTIVE_INPUT_REFUSALS {
                                return Err(error.error);
                            }
                        } else {
                            consecutive = 0;
                        }
                    }
                } else {
                    let mut byte = [0];
                    match reader.read(&mut byte).await {
                        Ok(0) | Err(_) => Ok(()),
                        Ok(_) => Err(RemoteDesktopError::new("remote_desktop_protocol_invalid")),
                    }
                }
            };
            let released = async {
                if let Some(input) = &target.input {
                    let mut done = input.released.clone();
                    done.wait_for(|result| result.is_some())
                        .await
                        .map_err(|_| crate::frames::invalid())?;
                    Err(RemoteDesktopError::new("remote_desktop_control_expired"))
                } else {
                    std::future::pending::<Result<()>>().await
                }
            };
            let outbound = async {
                let mut pixels: Option<Vec<u8>> = None;
                let mut sent_pixels = false;
                let mut last_sent_fence: Option<u64> = None;
                loop {
                    let (mut frame, refresh_proof) = frames.next_for_relay().await?;
                    let mut header = crate::frames::FrameHeader::decode(&frame)?;
                    if header.encoding == crate::frames::JPEG {
                        pixels = Some(frame[crate::frames::HEADER_BYTES..].to_vec());
                    }
                    // A shared poller may still cache the observation captured
                    // before takeover. Only send proofs for this native lease.
                    if target
                        .input
                        .as_ref()
                        .is_some_and(|input| header.fence != input.fence)
                    {
                        continue;
                    }
                    // A view transport can carry proofs for a separate control
                    // RPC. Pure observers still skip unchanged pixels and fence.
                    if sent_pixels
                        && target.input.is_none()
                        && !refresh_proof
                        && header.encoding == crate::frames::UNCHANGED
                        && last_sent_fence == Some(header.fence)
                    {
                        continue;
                    }
                    if !sent_pixels && header.encoding == crate::frames::UNCHANGED {
                        let jpeg = pixels.as_ref().ok_or_else(crate::frames::invalid)?;
                        header.encoding = crate::frames::JPEG;
                        header.payload_bytes = jpeg.len() as u32;
                        frame = header.encode()?.to_vec();
                        frame.extend_from_slice(jpeg);
                    }
                    if writer.lock().await.write_all(&frame).await.is_err() {
                        return Ok(());
                    }
                    sent_pixels = true;
                    last_sent_fence = Some(header.fence);
                }
            };
            tokio::select! { result = inbound => result, result = outbound => result, result = released => result }
        }
    }
}

async fn relay(
    mut viewer: ViewerStream,
    target: BridgeTarget,
    state: &watch::Sender<BridgeState>,
) -> Result<()> {
    let mut server = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(target.addr))
        .await
        .map_err(|_| RemoteDesktopError::new("remote_desktop_connect_timeout"))?
        .map_err(|_| RemoteDesktopError::new("remote_desktop_connect_failed"))?;
    let _ = server.set_nodelay(true);
    if target.adapter == Adapter::Vnc {
        tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            rfb::authenticate(&mut server, target.password.as_deref()),
        )
        .await
        .map_err(|_| RemoteDesktopError::new("remote_desktop_handshake_timeout"))??;
    }
    drop(target.password);
    if target.adapter == Adapter::Vnc {
        tokio::time::timeout(HANDSHAKE_TIMEOUT, rfb::present_authenticated(&mut viewer))
            .await
            .map_err(|_| RemoteDesktopError::new("remote_desktop_handshake_timeout"))??;
    }
    let _ = state.send(BridgeState::Connected);
    // Either side ending ends the session. A viewer that goes away (end of
    // stream, or its pipe dropped mid-write) is a clean close; a server
    // failure is a lost connection. The server closing is relayed to the
    // viewer as end of stream so its transport closes too.
    let read_only = target.read_only;
    let adapter = target.adapter;
    let (mut viewer_read, mut viewer_write) = tokio::io::split(viewer);
    let (mut server_read, mut server_write) = server.split();
    let upstream = async {
        if read_only {
            if adapter != Adapter::Vnc {
                return Err(RemoteDesktopError::new("remote_desktop_binding_cannot_be_read_only"));
            }
            return rfb::relay_view_only_upstream(&mut viewer_read, &mut server_write).await;
        }
        let mut buffer = vec![0; PIPE_BYTES];
        loop {
            let read = match viewer_read.read(&mut buffer).await {
                Ok(0) | Err(_) => return Ok(()),
                Ok(read) => read,
            };
            server_write
                .write_all(&buffer[..read])
                .await
                .map_err(|_| RemoteDesktopError::new("remote_desktop_connection_lost"))?;
        }
    };
    let downstream = async {
        let mut buffer = vec![0; PIPE_BYTES];
        loop {
            let read = server_read
                .read(&mut buffer)
                .await
                .map_err(|_| RemoteDesktopError::new("remote_desktop_connection_lost"))?;
            if read == 0 {
                let _ = viewer_write.shutdown().await;
                return Ok(());
            }
            if viewer_write.write_all(&buffer[..read]).await.is_err() {
                return Ok(());
            }
        }
    };
    tokio::select! {
        result = upstream => result,
        result = downstream => result,
    }
}

/// Binary WebSocket frames ⇄ an in-memory byte stream. Ends when either side
/// closes; text frames are a protocol violation for an RFB viewer.
async fn pump(
    viewer: WebSocketStream<TcpStream>,
    io: DuplexStream,
    native_frames: bool
) -> Result<()> {
    let lost = |_| RemoteDesktopError::new("remote_desktop_connection_lost");
    let (mut sink, mut stream) = viewer.split();
    let (mut reader, mut writer) = tokio::io::split(io);
    let inbound = async {
        while let Some(message) = stream.next().await {
            match message.map_err(|_| RemoteDesktopError::new("remote_desktop_connection_lost"))? {
                Message::Binary(bytes) => writer.write_all(&bytes).await.map_err(lost)?,
                Message::Close(_) => break,
                Message::Text(_) => {
                    return Err(RemoteDesktopError::new("remote_desktop_protocol_invalid"))
                }
                Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
            }
        }
        Ok(())
    };
    let outbound = async {
        let mut buffer = vec![0; PIPE_BYTES];
        loop {
            if native_frames {
                match crate::frames::read_frame(&mut reader).await {
                    Ok(frame) => sink
                        .send(Message::Binary(frame.into()))
                        .await
                        .map_err(|_| RemoteDesktopError::new("remote_desktop_connection_lost"))?,
                    Err(_) => {
                        let _ = sink.send(Message::Close(None)).await;
                        return Ok(());
                    }
                }
                continue;
            }
            let read = reader.read(&mut buffer).await.map_err(lost)?;
            if read == 0 {
                let _ = sink.send(Message::Close(None)).await;
                return Ok(());
            }
            sink.send(Message::Binary(buffer[..read].to_vec().into()))
                .await
                .map_err(|_| RemoteDesktopError::new("remote_desktop_connection_lost"))?;
        }
    };
    tokio::select! {
        result = inbound => result,
        result = outbound => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    async fn fake_vnc_server(password_ok: bool) -> (SocketAddr, JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(b"RFB 003.008\n").await.unwrap();
            let mut banner = [0; 12];
            socket.read_exact(&mut banner).await.unwrap();
            socket.write_all(&[1, 2]).await.unwrap();
            let mut chosen = [0; 1];
            socket.read_exact(&mut chosen).await.unwrap();
            socket.write_all(b"0123456789abcdef").await.unwrap();
            let mut response = [0; 16];
            socket.read_exact(&mut response).await.unwrap();
            let ok = password_ok
                && response == rfb::vnc_auth_response("secret", b"0123456789abcdef");
            if !ok {
                socket.write_all(&1u32.to_be_bytes()).await.unwrap();
                socket.write_all(&4u32.to_be_bytes()).await.unwrap();
                socket.write_all(b"nope").await.unwrap();
                return Vec::new();
            }
            socket.write_all(&0u32.to_be_bytes()).await.unwrap();
            // ClientInit from the viewer, then a fake ServerInit-ish payload.
            let mut client_init = [0; 1];
            socket.read_exact(&mut client_init).await.unwrap();
            socket.write_all(b"SERVERINIT").await.unwrap();
            // Hold the connection until the bridge hangs up.
            let mut rest = Vec::new();
            let _ = socket.read_to_end(&mut rest).await;
            client_init.to_vec()
        });
        (addr, task)
    }

    async fn connect(url: &str, origin: Option<&str>) -> std::result::Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>, ()> {
        let mut request = url.into_client_request().unwrap();
        if let Some(origin) = origin {
            request.headers_mut().insert("origin", origin.parse().unwrap());
        }
        request
            .headers_mut()
            .insert("sec-websocket-protocol", "binary".parse().unwrap());
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(socket, response)| {
                assert_eq!(
                    response.headers().get("sec-websocket-protocol").unwrap(),
                    "binary"
                );
                socket
            })
            .map_err(|_| ())
    }

    async fn read_binary(socket: &mut WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>, len: usize) -> Vec<u8> {
        let mut out = Vec::new();
        while out.len() < len {
            match socket.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => out.extend_from_slice(&bytes),
                other => panic!("unexpected {other:?}"),
            }
        }
        out
    }

    struct TestInput {
        calls: Arc<std::sync::atomic::AtomicUsize>,
        renew: Arc<std::sync::atomic::AtomicBool>,
        refused: bool,
    }
    impl crate::frames::NativeInputSink for TestInput {
        fn fence(&self) -> u64 {
            2
        }
        fn input(&self, _: crate::frames::NativeInput) -> crate::frames::NativeInputFuture {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let refused = self.refused;
            Box::pin(async move {
                if refused {
                    Err(crate::frames::NativeInputError::refused(
                        "remote_desktop_input_invalid",
                    ))
                } else {
                    Ok(())
                }
            })
        }
        fn renew(&self) -> crate::frames::FrameFuture<()> {
            let live = self.renew.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if live {
                    Ok(())
                } else {
                    Err(crate::frames::invalid())
                }
            })
        }
        fn release(&self) -> crate::frames::FrameFuture<()> {
            Box::pin(async { Ok(()) })
        }
    }
    async fn native_bridge(
        refused: bool,
        source: Arc<dyn crate::frames::FrameSource>,
    ) -> (
        Bridge,
        tokio::io::DuplexStream,
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<std::sync::atomic::AtomicBool>,
    ) {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let renew = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let input = crate::frames::NativeInputLease::new(Arc::new(TestInput {
            calls: calls.clone(),
            renew: renew.clone(),
            refused,
        }));
        let bridge = Bridge::start_frames(
            FramesTarget {
                hub: Arc::new(crate::frames::FrameHub::default()),
                target_id: "sandbox:a".into(),
                principal: "local-owner".into(),
                source,
                input: Some(input),
            },
            Attachment::Remote,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let (viewer, pipe) = tokio::io::duplex(64 * 1024);
        bridge.attach_handle().attach(Box::new(pipe)).unwrap();
        (bridge, viewer, calls, renew)
    }
    fn test_source() -> Arc<dyn crate::frames::FrameSource> {
        crate::frames::tests::gate_source(Arc::new(std::sync::atomic::AtomicBool::new(true)), false)
    }
    #[tokio::test]
    async fn opted_in_input_gets_a_correlated_receipt_through_the_native_pump() {
        for refused in [false, true] {
            let (_bridge, mut viewer, _, _) = native_bridge(refused, test_source()).await;
            let message = serde_json::to_vec(&serde_json::json!({
                "sequence": 77, "input": {
                    "frameId":uuid::Uuid::new_v4().to_string(),
                    "action":{"kind":"pressKey","chord":"Tab"}
                }
            }))
            .unwrap();
            viewer.write_u32(message.len() as u32).await.unwrap();
            viewer.write_all(&message).await.unwrap();
            let receipt = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let packet = crate::frames::read_frame(&mut viewer).await.unwrap();
                    if packet.starts_with(b"CGIR") {
                        break packet;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(&receipt[4..8], &77_u32.to_be_bytes());
            assert_eq!(receipt[8], if refused { 1 } else { 0 });
        }
    }
    #[tokio::test]
    async fn native_input_eof_closes_cleanly_and_refusals_are_bounded() {
        let (mut bridge, viewer, _, _) = native_bridge(false, test_source()).await;
        drop(viewer);
        assert_eq!(bridge.finished().await, BridgeState::Closed);
        let (mut bridge, mut viewer, calls, _) = native_bridge(true, test_source()).await;
        let message = serde_json::to_vec(&serde_json::json!({"frameId":uuid::Uuid::new_v4().to_string(),"action":{"kind":"pressKey","chord":"Tab"}})).unwrap();
        for _ in 0..MAX_CONSECUTIVE_INPUT_REFUSALS {
            viewer.write_u32(message.len() as u32).await.unwrap();
            viewer.write_all(&message).await.unwrap();
        }
        assert_eq!(
            bridge.finished().await,
            BridgeState::Failed(RemoteDesktopError::new("remote_desktop_input_invalid"))
        );
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            MAX_CONSECUTIVE_INPUT_REFUSALS
        );
    }
    #[tokio::test(start_paused = true)]
    async fn native_release_ends_an_attached_relay() {
        let (mut bridge, _viewer, _, renew) = native_bridge(false, test_source()).await;
        tokio::task::yield_now().await;
        renew.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            bridge.finished().await,
            BridgeState::Failed(RemoteDesktopError::new("remote_desktop_control_expired"))
        );
    }
    #[tokio::test]
    async fn mismatched_fence_is_skipped_and_first_unchanged_frame_uses_cached_jpeg() {
        struct Source(
            Arc<dyn crate::frames::FrameSource>,
            std::sync::atomic::AtomicUsize,
        );
        impl crate::frames::FrameSource for Source {
            fn authorize(&self) -> crate::frames::FrameFuture<()> {
                self.0.authorize()
            }
            fn capture(&self) -> crate::frames::FrameFuture<crate::frames::CapturedFrame> {
                let capture = self.0.capture();
                let fence = if self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    1
                } else {
                    2
                };
                Box::pin(async move {
                    let mut frame = capture.await?;
                    frame.fence = fence;
                    Ok(frame)
                })
            }
        }
        let source = Arc::new(Source(
            test_source(),
            std::sync::atomic::AtomicUsize::new(0),
        ));
        let (bridge, mut viewer, _, _) = native_bridge(false, source).await;
        let mut bytes = [0; crate::frames::HEADER_BYTES];
        tokio::time::timeout(Duration::from_secs(3), viewer.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        let header = crate::frames::FrameHeader::decode(&bytes).unwrap();
        assert_eq!(header.fence, 2);
        assert_eq!(header.encoding, crate::frames::JPEG);
        assert!(header.payload_bytes > 0);
        bridge.close();
    }
    #[tokio::test]
    async fn view_only_session_suppresses_redundant_unchanged_frames_while_control_preserves_them() {
        // View-only (`input: None`): receives first JPEG, then suppresses identical UNCHANGED ticks.
        let bridge = Bridge::start_frames(
            FramesTarget {
                hub: Arc::new(crate::frames::FrameHub::default()),
                target_id: "sandbox:view-only".into(),
                principal: "local-owner".into(),
                source: test_source(),
                input: None,
            },
            Attachment::Remote,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let (mut viewer, pipe) = tokio::io::duplex(64 * 1024);
        bridge.attach_handle().attach(Box::new(pipe)).unwrap();
        let first = tokio::time::timeout(Duration::from_secs(3), crate::frames::read_frame(&mut viewer))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            crate::frames::FrameHeader::decode(&first).unwrap().encoding,
            crate::frames::JPEG
        );
        // Second identical tick (500 ms observer interval) must NOT arrive for view-only.
        let second = tokio::time::timeout(
            Duration::from_millis(750),
            crate::frames::read_frame(&mut viewer),
        )
        .await;
        assert!(second.is_err(), "view-only must suppress redundant UNCHANGED headers");
        bridge.close();
    }
    #[tokio::test(start_paused = true)]
    async fn rpc_controller_gets_static_proofs_until_lease_loss_but_observer_does_not() {
        use crate::frames::{read_frame, FrameHeader, FrameSource, UNCHANGED};
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Screen {
            inner: Arc<dyn FrameSource>,
            held: Arc<AtomicBool>,
            controller: bool,
        }
        impl FrameSource for Screen {
            fn authorize(&self) -> crate::frames::FrameFuture<()> {
                self.inner.authorize()
            }
            fn capture(&self) -> crate::frames::FrameFuture<crate::frames::CapturedFrame> {
                let capture = self.inner.capture();
                let held = self.held.load(Ordering::SeqCst);
                Box::pin(async move {
                    let mut frame = capture.await?;
                    frame.human_controlled = held;
                    frame.fence = if held { 1 } else { 2 };
                    Ok(frame)
                })
            }
            fn needs_control_proofs(&self, _fence: u64) -> bool {
                self.controller
            }
        }
        let hub = Arc::new(crate::frames::FrameHub::default());
        let held = Arc::new(AtomicBool::new(true));
        let open = |controller: bool| {
            let target = FramesTarget {
                hub: hub.clone(),
                target_id: "sandbox:rpc".into(),
                principal: if controller {
                    "local-owner"
                } else {
                    "device:observer"
                }
                .into(),
                source: Arc::new(Screen {
                    inner: test_source(),
                    held: held.clone(),
                    controller,
                }),
                input: None,
            };
            async move {
                let bridge = Bridge::start_frames(target, Attachment::Remote, TICKET_TTL)
                    .await
                    .unwrap();
                let (viewer, pipe) = tokio::io::duplex(64 * 1024);
                bridge.attach_handle().attach(Box::new(pipe)).unwrap();
                (bridge, viewer)
            }
        };
        let (observer, mut view) = open(false).await;
        let (controller, mut input) = open(true).await;
        let first = FrameHeader::decode(&read_frame(&mut input).await.unwrap()).unwrap();
        read_frame(&mut view).await.unwrap();
        let budget = Duration::from_millis(750);
        let bytes = tokio::time::timeout(budget, read_frame(&mut input))
            .await
            .unwrap()
            .unwrap();
        let proof = FrameHeader::decode(&bytes).unwrap();
        assert_eq!(proof.encoding, UNCHANGED);
        assert_eq!(proof.fence, 1);
        assert_ne!(proof.frame_id, first.frame_id);
        assert!(tokio::time::timeout(budget, read_frame(&mut view))
            .await
            .is_err());
        held.store(false, Ordering::SeqCst);
        hub.wake("sandbox:rpc");
        for reader in [&mut input, &mut view] {
            tokio::time::timeout(budget, async {
                loop {
                    let bytes = read_frame(reader).await.unwrap();
                    if FrameHeader::decode(&bytes).unwrap().fence == 2 {
                        break;
                    }
                }
            })
            .await
            .unwrap();
            assert!(tokio::time::timeout(budget, read_frame(reader))
                .await
                .is_err());
        }
        observer.close();
        controller.close();
    }

    #[tokio::test(start_paused = true)]
    async fn refusal_audits_are_coalesced_with_a_final_flush() {
        let mut audit = InputRefusals::new("sandbox:a", "owner", 1);
        for _ in 0..10 {
            audit.record("remote_desktop_input_invalid");
        }
        assert_eq!(audit.count, 10);
        tokio::time::advance(INPUT_AUDIT_INTERVAL).await;
        audit.record("remote_desktop_input_stale_frame");
        assert_eq!(audit.count, 0);
        audit.record("remote_desktop_input_invalid");
        assert_eq!(audit.count, 1);
        audit.flush();
        assert_eq!(audit.count, 0);
    }
    #[test]
    fn origins_are_limited_to_the_app() {
        assert!(origin_allowed(None));
        assert!(origin_allowed(Some("tauri://localhost")));
        assert!(origin_allowed(Some("http://tauri.localhost")));
        assert!(origin_allowed(Some("http://localhost:3000")));
        assert!(origin_allowed(Some("http://127.0.0.1:3000")));
        assert!(!origin_allowed(Some("https://evil.example")));
        assert!(!origin_allowed(Some("http://localhost.evil.example")));
        assert!(!origin_allowed(Some("file://localhost/x")));
        assert!(!origin_allowed(Some("null")));
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }

    #[tokio::test]
    async fn a_viewer_gets_an_authenticated_stream_and_never_the_password() {
        let (addr, server) = fake_vnc_server(true).await;
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: Some("secret".into()),
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        assert!(bridge.url.as_deref().unwrap().starts_with("ws://127.0.0.1:"));
        let mut viewer = connect(bridge.url.as_deref().unwrap(), Some("tauri://localhost")).await.unwrap();
        // The Host presents itself as a 3.8 server offering only None.
        assert_eq!(read_binary(&mut viewer, 12).await, b"RFB 003.008\n");
        viewer.send(Message::Binary(b"RFB 003.008\n".to_vec().into())).await.unwrap();
        assert_eq!(read_binary(&mut viewer, 2).await, [1, rfb::SECURITY_NONE]);
        viewer.send(Message::Binary(vec![rfb::SECURITY_NONE].into())).await.unwrap();
        assert_eq!(read_binary(&mut viewer, 4).await, 0u32.to_be_bytes());
        viewer.send(Message::Binary(vec![1].into())).await.unwrap();
        assert_eq!(read_binary(&mut viewer, 10).await, b"SERVERINIT");
        assert_eq!(bridge.state(), BridgeState::Connected);
        viewer.close(None).await.unwrap();
        assert_eq!(bridge.finished().await, BridgeState::Closed);
        // The viewer's ClientInit reached the server unchanged.
        assert_eq!(server.await.unwrap(), vec![1]);
    }

    #[tokio::test]
    async fn the_ticket_is_single_use_and_wrong_paths_or_origins_are_refused() {
        let (addr, _server) = fake_vnc_server(true).await;
        let bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: Some("secret".into()),
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let base = bridge.url.as_deref().unwrap().rsplit_once('/').unwrap().0.to_owned();
        assert!(connect(&format!("{base}/wrong"), None).await.is_err());
        assert!(connect(bridge.url.as_deref().unwrap(), Some("https://evil.example")).await.is_err());
        let _first = connect(bridge.url.as_deref().unwrap(), None).await.unwrap();
        // The listener is gone after the first accepted upgrade.
        assert!(connect(bridge.url.as_deref().unwrap(), None).await.is_err());
    }

    #[tokio::test]
    async fn authentication_failure_is_reported_and_closes_the_viewer() {
        let (addr, _server) = fake_vnc_server(false).await;
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: Some("wrong".into()),
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let mut viewer = connect(bridge.url.as_deref().unwrap(), None).await.unwrap();
        match bridge.finished().await {
            BridgeState::Failed(error) => {
                assert_eq!(error.code, "remote_desktop_auth_failed");
                assert_eq!(error.detail.as_deref(), Some("nope"));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(viewer.next().await, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    }

    #[tokio::test]
    async fn an_unused_ticket_expires_and_host_close_ends_a_live_session() {
        let (addr, _server) = fake_vnc_server(true).await;
        let mut idle = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: None,
                read_only: false,
            },
            Attachment::Loopback,
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        match idle.finished().await {
            BridgeState::Failed(error) => assert_eq!(error.code, "remote_desktop_ticket_expired"),
            other => panic!("unexpected {other:?}"),
        }

        // A raw `none` bridge: bytes pass through untouched until the Host closes.
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        let _echo = tokio::spawn(async move {
            let (mut socket, _) = echo.accept().await.unwrap();
            let mut buf = [0; 5];
            socket.read_exact(&mut buf).await.unwrap();
            socket.write_all(&buf).await.unwrap();
            std::future::pending::<()>().await;
        });
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr: echo_addr,
                adapter: Adapter::None,
                password: None,
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let mut viewer = connect(bridge.url.as_deref().unwrap(), None).await.unwrap();
        viewer.send(Message::Binary(b"hello".to_vec().into())).await.unwrap();
        assert_eq!(read_binary(&mut viewer, 5).await, b"hello");
        bridge.close();
        assert_eq!(bridge.finished().await, BridgeState::Closed);
        assert!(matches!(viewer.next().await, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    }

    #[tokio::test]
    async fn an_unreachable_server_fails_the_session() {
        let unused = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = unused.local_addr().unwrap();
        drop(unused);
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: None,
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let _viewer = connect(bridge.url.as_deref().unwrap(), None).await.unwrap();
        match bridge.finished().await {
            BridgeState::Failed(error) => assert_eq!(error.code, "remote_desktop_connect_failed"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_remote_viewer_attaches_once_and_gets_the_authenticated_stream() {
        let (addr, server) = fake_vnc_server(true).await;
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: Some("secret".into()),
                read_only: false,
            },
            Attachment::Remote,
            TICKET_TTL,
        )
        .await
        .unwrap();
        // No listener: nothing on loopback carries a remote session.
        assert!(bridge.url.is_none());
        let handle = bridge.attach_handle();
        let (mut viewer, host_end) = tokio::io::duplex(PIPE_BYTES);
        handle.attach(Box::new(host_end)).unwrap();
        let (_, spare) = tokio::io::duplex(8);
        assert_eq!(
            handle.attach(Box::new(spare)).unwrap_err().code,
            "remote_desktop_session_attached"
        );
        let mut banner = [0; 12];
        viewer.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"RFB 003.008\n");
        viewer.write_all(b"RFB 003.008\n").await.unwrap();
        let mut offer = [0; 2];
        viewer.read_exact(&mut offer).await.unwrap();
        assert_eq!(offer, [1, rfb::SECURITY_NONE]);
        viewer.write_all(&[rfb::SECURITY_NONE]).await.unwrap();
        let mut result = [0; 4];
        viewer.read_exact(&mut result).await.unwrap();
        assert_eq!(result, 0u32.to_be_bytes());
        viewer.write_all(&[1]).await.unwrap();
        let mut init = [0; 10];
        viewer.read_exact(&mut init).await.unwrap();
        assert_eq!(&init, b"SERVERINIT");
        assert_eq!(bridge.state(), BridgeState::Connected);
        // The transport going away is a clean end of the session.
        drop(viewer);
        assert_eq!(bridge.finished().await, BridgeState::Closed);
        assert_eq!(server.await.unwrap(), vec![1]);
    }

    #[tokio::test]
    async fn a_remote_bridge_expires_unattached_and_a_loopback_bridge_refuses_attach() {
        let (addr, _server) = fake_vnc_server(true).await;
        let mut idle = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: None,
                read_only: false,
            },
            Attachment::Remote,
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        let late = idle.attach_handle();
        match idle.finished().await {
            BridgeState::Failed(error) => assert_eq!(error.code, "remote_desktop_ticket_expired"),
            other => panic!("unexpected {other:?}"),
        }
        let (_, stream) = tokio::io::duplex(8);
        assert_eq!(late.attach(Box::new(stream)).unwrap_err().code, "remote_desktop_session_not_found");

        let loopback = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: None,
                read_only: false,
            },
            Attachment::Loopback,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let (_, stream) = tokio::io::duplex(8);
        assert_eq!(
            loopback.attach_handle().attach(Box::new(stream)).unwrap_err().code,
            "remote_desktop_session_attached"
        );
    }

    #[tokio::test]
    async fn the_server_closing_ends_the_remote_viewer_stream() {
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        let _echo = tokio::spawn(async move {
            let (mut socket, _) = echo.accept().await.unwrap();
            socket.write_all(b"bye").await.unwrap();
        });
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr: echo_addr,
                adapter: Adapter::None,
                password: None,
                read_only: false,
            },
            Attachment::Remote,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let (mut viewer, host_end) = tokio::io::duplex(PIPE_BYTES);
        bridge.attach_handle().attach(Box::new(host_end)).unwrap();
        let mut received = Vec::new();
        viewer.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, b"bye");
        assert_eq!(bridge.finished().await, BridgeState::Closed);
    }
    #[tokio::test]
    async fn frames_adapter_cannot_start_a_tcp_upstream() {
        assert!(Bridge::start(
            BridgeTarget {
                addr: "127.0.0.1:9".parse().unwrap(),
                adapter: Adapter::CogniaFrames,
                password: None,
                read_only: false,
            },
            Attachment::Remote,
            TICKET_TTL
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn read_only_vnc_bridge_blocks_input_even_when_upstream_offers_only_none() {
        // Upstream VNC server offering ONLY SecurityTypes=None (no auth).
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(b"RFB 003.008\n").await.unwrap();
            let mut banner = [0u8; 12];
            socket.read_exact(&mut banner).await.unwrap();
            socket.write_all(&[1, rfb::SECURITY_NONE]).await.unwrap();
            assert_eq!(socket.read_u8().await.unwrap(), rfb::SECURITY_NONE);
            socket.write_u32(0).await.unwrap();
            socket.write_all(b"SERVERINIT").await.unwrap();
            let mut received = Vec::new();
            let _ = socket.read_to_end(&mut received).await;
            received
        });
        let mut bridge = Bridge::start(
            BridgeTarget {
                addr,
                adapter: Adapter::Vnc,
                password: Some("view-pass".into()),
                read_only: true,
            },
            Attachment::Remote,
            TICKET_TTL,
        )
        .await
        .unwrap();
        let (mut viewer, host_end) = tokio::io::duplex(PIPE_BYTES);
        bridge.attach_handle().attach(Box::new(host_end)).unwrap();
        let mut banner = [0u8; 12];
        viewer.read_exact(&mut banner).await.unwrap();
        viewer.write_all(b"RFB 003.008\n").await.unwrap();
        let mut offer = [0u8; 2];
        viewer.read_exact(&mut offer).await.unwrap();
        viewer.write_all(&[rfb::SECURITY_NONE]).await.unwrap();
        let mut result = [0u8; 4];
        viewer.read_exact(&mut result).await.unwrap();
        // Send ClientInit(shared=0), KeyEvent, PointerEvent, ClientCutText, FramebufferUpdateRequest.
        let fb_req = [3u8, 1, 0, 0, 0, 0, 0, 100, 0, 100];
        viewer.write_all(&[0]).await.unwrap();
        viewer.write_all(&[4, 1, 0, 0, 0, 0, 0, b'x']).await.unwrap();
        viewer.write_all(&[5, 1, 0, 5, 0, 5]).await.unwrap();
        viewer.write_all(&[6, 0, 0, 0, 0, 0, 0, 3, b'a', b'b', b'c']).await.unwrap();
        viewer.write_all(&fb_req).await.unwrap();
        let mut init = [0u8; 10];
        viewer.read_exact(&mut init).await.unwrap();
        assert_eq!(&init, b"SERVERINIT");
        drop(viewer);
        assert_eq!(bridge.finished().await, BridgeState::Closed);
        let mut expected = vec![1u8];
        expected.extend_from_slice(&fb_req);
        assert_eq!(server.await.unwrap(), expected);
    }
    /// Requires a real loopback socket; run outside a sandbox that refuses bind.
    #[tokio::test]
    async fn native_loopback_ticket_cannot_attach_to_another_target() {
        let hub = Arc::new(crate::frames::FrameHub::default());
        let source = crate::frames::tests::gate_source(
            Arc::new(std::sync::atomic::AtomicBool::new(true)),
            false
        );
        let first = Bridge::start_frames(
            FramesTarget {
                principal: "local-owner".into(),
                input: None,
                hub: hub.clone(),
                target_id: "sandbox:a".into(),
                source: source.clone()
            },
            Attachment::Loopback,
            TICKET_TTL
        )
        .await
        .unwrap();
        let mut second = Bridge::start_frames(
            FramesTarget {
                principal: "local-owner".into(),
                input: None,
                hub,
                target_id: "managed-desktop:b".into(),
                source
            },
            Attachment::Loopback,
            TICKET_TTL
        )
        .await
        .unwrap();
        let mut wrong = url::Url::parse(second.url.as_ref().unwrap()).unwrap();
        wrong.set_path(url::Url::parse(first.url.as_ref().unwrap()).unwrap().path());
        assert!(tokio_tungstenite::connect_async(wrong.as_str())
            .await
            .is_err());
        let (mut viewer, _) = tokio_tungstenite::connect_async(second.url.as_ref().unwrap())
            .await
            .unwrap();
        let message = viewer.next().await.unwrap().unwrap();
        assert!(matches!(message, Message::Binary(_)));
        second.close();
        assert_eq!(second.finished().await, BridgeState::Closed);
        first.close();
    }
}
