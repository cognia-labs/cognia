//! Feishu/Lark long-connection WebSocket client.
//!
//! Unlike Slack socket-mode / Discord gateway (plain JSON text frames over the
//! generic `ws_client.rs` passthrough), Feishu's long connection speaks a
//! **protobuf binary** framing (`pbbp2.Frame`) over ByteDance's long-conn
//! infra. The generic passthrough cannot handle it (it discards binary frames),
//! so Lark gets this dedicated client.
//!
//! Protocol (verified against `larksuite/oapi-sdk-go` `ws` package + Feishu docs):
//!   1. Handshake: `POST https://open.feishu.cn/callback/ws/endpoint` with
//!      `{"AppID","AppSecret"}` → `{code,msg,data:{URL,ClientConfig}}`. The
//!      returned `URL` already carries `device_id` / `service_id`, so we dial
//!      it verbatim.
//!   2. Each WS message is a protobuf `Frame`. `method==0` is a Control frame
//!      (server ping/pong → config update, no reply); `method==1` is a Data
//!      frame carrying an event.
//!   3. Data payloads may be chunked across frames (`sum`/`seq` headers, keyed
//!      by `message_id`); reassemble then optionally gunzip.
//!   4. After handling a complete event, ack by echoing the inbound frame with
//!      payload `{"code":200,"headers":{},"data":null}` + a `biz_rt` header.
//!      Card callbacks instead carry the base64 JSON callback reply in `data`,
//!      after waiting up to 2.5s for the renderer (must land within ~3s).
//!   5. Client sends its own ping Control frame every `PingInterval`.
//!
//! Emits to the renderer:
//!   `connectors://lark-ws/<handleId>/event`  — a complete event envelope (JSON string)
//!   `connectors://lark-ws/<handleId>/status` — lifecycle updates (`connected` / `reconnecting`)
//!   `connectors://lark-ws/<handleId>/close`  — the connection loop terminated
//!
//! A stable handle id (UUIDv4) is returned to the TS transport; `close(id)`
//! cancels the reconnect loop and drops the socket.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use prost::Message as _;
use serde::Deserialize;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{self, Message};
use uuid::Uuid;

use cognia_net::proxy_config;

use super::axum_app::EventEmitter;
use super::{lark_callback_reply, ws_client};

const ENDPOINT_URL: &str = "https://open.feishu.cn/callback/ws/endpoint";

// Frame.method values.
const METHOD_CONTROL: i32 = 0;
const METHOD_DATA: i32 = 1;

// Header keys (ws/const.go).
const H_TYPE: &str = "type";
const H_MESSAGE_ID: &str = "message_id";
const H_SUM: &str = "sum";
const H_SEQ: &str = "seq";
const H_BIZ_RT: &str = "biz_rt";

// `type` header values.
const T_PING: &str = "ping";
const T_EVENT: &str = "event";
const T_CARD: &str = "card";

/// 5s cap on holding incomplete chunked messages — matches the SDK's cache TTL.
const REASSEMBLY_TTL: Duration = Duration::from_secs(5);
/// Hard cap on inflated/reassembled WS payloads (A15).
const MAX_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;
/// Hard cap on concurrent incomplete chunked messages in the reassembler (A15).
const MAX_REASSEMBLY_MESSAGES: usize = 256;
/// Hard cap on chunk count per message (A15).
const MAX_REASSEMBLY_CHUNKS: usize = 64;
/// Hard cap on buffered bytes across all partial messages (A15).
const MAX_REASSEMBLY_TOTAL_BYTES: usize = 16 * 1024 * 1024;
/// Default client ping cadence when the server omits `PingInterval`.
const DEFAULT_PING_INTERVAL_MS: u64 = 120_000;

// ---------------------------------------------------------------------------
// pbbp2 protobuf frame (manual prost derive — no .proto / build.rs)
// ---------------------------------------------------------------------------

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct Header {
    #[prost(string, tag = "1")]
    pub key: String,
    #[prost(string, tag = "2")]
    pub value: String,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct Frame {
    #[prost(int64, tag = "1")]
    pub seqid: i64,
    // pbbp2 `logid` (tag 2) is a NUMERIC varint on the wire, not a string — the
    // string log id is a separate higher-tag field. Declaring this as `String`
    // made prost reject EVERY inbound frame with "logid: invalid wire type:
    // Varint (expected LengthDelimited)", so all events were silently dropped
    // (the decode error was logged at debug and invisible at the INFO log level).
    #[prost(uint64, tag = "2")]
    pub logid: u64,
    #[prost(int32, tag = "3")]
    pub service: i32,
    #[prost(int32, tag = "4")]
    pub method: i32,
    #[prost(message, repeated, tag = "5")]
    pub headers: Vec<Header>,
    #[prost(string, tag = "6")]
    pub payload_encoding: String,
    #[prost(string, tag = "7")]
    pub payload_type: String,
    #[prost(bytes = "vec", tag = "8")]
    pub payload: Vec<u8>,
}

impl Frame {
    fn header(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key == key)
            .map(|h| h.value.as_str())
    }

    fn set_header(&mut self, key: &str, value: String) {
        if let Some(h) = self.headers.iter_mut().find(|h| h.key == key) {
            h.value = value;
        } else {
            self.headers.push(Header {
                key: key.to_string(),
                value,
            });
        }
    }
}

/// Build the client's keepalive ping (a Control frame with `type=ping`).
fn ping_frame(service: i32) -> Frame {
    Frame {
        service,
        method: METHOD_CONTROL,
        headers: vec![Header {
            key: H_TYPE.to_string(),
            value: T_PING.to_string(),
        }],
        ..Default::default()
    }
}

/// Turn an inbound DATA frame into its ack: echo the frame with the given HTTP
/// status code Response payload + a `biz_rt` header. The SDK keeps the same
/// `seqid` by mutating the original frame, which is what we do here.
fn build_ack_with_code(mut frame: Frame, biz_rt_ms: i64, code: u16) -> Frame {
    frame.set_header(H_BIZ_RT, biz_rt_ms.to_string());
    let resp = serde_json::json!({ "code": code, "headers": {}, "data": null });
    frame.payload = serde_json::to_vec(&resp).unwrap_or_default();
    frame.payload_encoding = String::new();
    frame.payload_type = String::new();
    frame
}

fn build_ack(frame: Frame, biz_rt_ms: i64) -> Frame {
    build_ack_with_code(frame, biz_rt_ms, 200)
}

fn build_callback_ack(frame: Frame, biz_rt_ms: i64, reply: serde_json::Value) -> Frame {
    let mut ack = build_ack(frame, biz_rt_ms);
    let data = base64::engine::general_purpose::STANDARD.encode(reply.to_string());
    ack.payload = serde_json::json!({ "code": 200, "headers": {}, "data": data })
        .to_string()
        .into_bytes();
    ack
}

/// Inflate a gzip payload when the frame says so, enforcing a hard byte bound
/// and surfacing decompression errors instead of silently returning raw bytes (A15).
fn maybe_inflate(encoding: &str, payload: Vec<u8>) -> Result<Vec<u8>, &'static str> {
    if encoding.eq_ignore_ascii_case("gzip") {
        use std::io::Read;
        let mut decoder = flate2::read::GzDecoder::new(payload.as_slice())
            .take((MAX_DECOMPRESSED_BYTES + 1) as u64);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|_| "gzip inflate failed")?;
        if out.len() > MAX_DECOMPRESSED_BYTES {
            return Err("gzip payload exceeds decompressed size limit");
        }
        return Ok(out);
    }
    if payload.len() > MAX_DECOMPRESSED_BYTES {
        return Err("payload exceeds size limit");
    }
    Ok(payload)
}

// ---------------------------------------------------------------------------
// Chunk reassembly
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Reassembler {
    parts: HashMap<String, PartialMessage>,
    total_bytes: usize,
}

struct PartialMessage {
    created_at: Instant,
    chunks: Vec<Option<Vec<u8>>>,
    bytes: usize,
}

impl Reassembler {
    /// Add one chunk; returns the concatenated payload once all `sum` chunks
    /// for `msg_id` have arrived, else `Ok(None)`. Drops entries older than the
    /// TTL and enforces bounded message/chunk/byte budgets (A15).
    fn combine(
        &mut self,
        msg_id: &str,
        seq: usize,
        sum: usize,
        data: Vec<u8>,
    ) -> Result<Option<Vec<u8>>, &'static str> {
        let now = Instant::now();
        self.parts.retain(|_, partial| {
            let keep = now.duration_since(partial.created_at) < REASSEMBLY_TTL;
            if !keep {
                self.total_bytes = self.total_bytes.saturating_sub(partial.bytes);
            }
            keep
        });

        if msg_id.is_empty() {
            return Err("chunked frame missing message_id");
        }
        if sum == 0 || sum > MAX_REASSEMBLY_CHUNKS {
            return Err("chunk count exceeds limit");
        }
        if seq >= sum {
            return Err("chunk sequence out of bounds");
        }
        if data.len() > MAX_DECOMPRESSED_BYTES {
            return Err("chunk exceeds message byte limit");
        }

        if !self.parts.contains_key(msg_id) {
            if self.parts.len() >= MAX_REASSEMBLY_MESSAGES {
                return Err("reassembly message table full");
            }
            if self.total_bytes.saturating_add(data.len()) > MAX_REASSEMBLY_TOTAL_BYTES {
                return Err("reassembly total byte budget exceeded");
            }
            self.parts.insert(
                msg_id.to_string(),
                PartialMessage {
                    created_at: now,
                    chunks: vec![None; sum],
                    bytes: 0,
                },
            );
        }

        let inconsistent = self
            .parts
            .get(msg_id)
            .is_some_and(|entry| entry.chunks.len() != sum);
        if inconsistent {
            if let Some(removed) = self.parts.remove(msg_id) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            return Err("inconsistent chunk count");
        }

        let (prev_len, entry_bytes) = {
            let entry = self.parts.get(msg_id).unwrap();
            (entry.chunks[seq].as_ref().map_or(0, Vec::len), entry.bytes)
        };
        let next_msg_bytes = entry_bytes
            .saturating_sub(prev_len)
            .saturating_add(data.len());
        if next_msg_bytes > MAX_DECOMPRESSED_BYTES {
            if let Some(removed) = self.parts.remove(msg_id) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            return Err("reassembled message exceeds byte limit");
        }
        let next_total_bytes = self
            .total_bytes
            .saturating_sub(prev_len)
            .saturating_add(data.len());
        if next_total_bytes > MAX_REASSEMBLY_TOTAL_BYTES {
            return Err("reassembly total byte budget exceeded");
        }

        let entry = self.parts.get_mut(msg_id).unwrap();
        entry.chunks[seq] = Some(data);
        entry.bytes = next_msg_bytes;
        self.total_bytes = next_total_bytes;

        if entry.chunks.iter().all(|p| p.is_some()) {
            let finished = self.parts.remove(msg_id).unwrap();
            self.total_bytes = self.total_bytes.saturating_sub(finished.bytes);
            Ok(Some(
                finished.chunks.into_iter().flatten().flatten().collect(),
            ))
        } else {
            Ok(None)
        }
    }
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct EndpointResp {
    code: i32,
    #[serde(default)]
    msg: String,
    data: Option<EndpointData>,
}

#[derive(Deserialize)]
struct EndpointData {
    #[serde(rename = "URL")]
    url: Option<String>,
    #[serde(rename = "ClientConfig")]
    client_config: Option<ClientConfig>,
}

#[derive(Deserialize, Clone)]
#[serde(default)]
struct ClientConfig {
    #[serde(rename = "PingInterval")]
    ping_interval: i32,
    #[serde(rename = "ReconnectCount")]
    reconnect_count: i32,
    #[serde(rename = "ReconnectInterval")]
    reconnect_interval: i32,
    #[serde(rename = "ReconnectNonce")]
    reconnect_nonce: i32,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            ping_interval: 120,
            reconnect_count: -1,
            reconnect_interval: 120,
            reconnect_nonce: 30,
        }
    }
}

impl ClientConfig {
    fn can_reconnect(&self, attempts: u32) -> bool {
        self.reconnect_count < 0 || attempts < self.reconnect_count as u32
    }

    fn ping_duration(&self) -> Duration {
        if self.ping_interval > 0 {
            Duration::from_secs(self.ping_interval as u64)
        } else {
            Duration::from_millis(DEFAULT_PING_INTERVAL_MS)
        }
    }
}

#[derive(Default)]
struct ConnectionPolicy {
    config: ClientConfig,
    reconnect_attempts: u32,
    fatal_error: bool,
    ever_connected: bool,
}

fn emit_ws_connected(emitter: &dyn EventEmitter, handle_id: &str, reconnected: bool, attempt: u32) {
    emitter.emit(
        &format!("connectors://lark-ws/{handle_id}/status"),
        serde_json::json!({
            "state": "connected",
            "reconnected": reconnected,
            "attempt": attempt,
        }),
    );
}

fn emit_ws_reconnecting(emitter: &dyn EventEmitter, handle_id: &str, attempt: u32, reason: &str) {
    emitter.emit(
        &format!("connectors://lark-ws/{handle_id}/status"),
        serde_json::json!({
            "state": "reconnecting",
            "attempt": attempt,
            "reason": reason,
        }),
    );
}

fn endpoint_service_id(endpoint: &str) -> Result<i32, String> {
    let parsed = url::Url::parse(endpoint).map_err(|e| format!("invalid WS URL: {e}"))?;
    parsed
        .query_pairs()
        .find(|(key, _)| key == "service_id")
        .ok_or_else(|| "WS URL missing service_id".to_string())?
        .1
        .parse()
        .map_err(|_| "WS URL invalid service_id".to_string())
}

fn apply_control_config(frame: &Frame, config: &mut ClientConfig) -> Result<bool, String> {
    if frame.method != METHOD_CONTROL
        || frame.header(H_TYPE) != Some("pong")
        || frame.payload.is_empty()
    {
        return Ok(false);
    }
    let next = serde_json::from_slice(&frame.payload)
        .map_err(|e| format!("invalid PONG ClientConfig: {e}"))?;
    *config = next;
    Ok(true)
}

// Mirrors the official SDK's distinction between ClientException (terminal)
// and ServerException (retryable), including the WS connection-limit code.
fn endpoint_error_is_fatal(http_status: u16, code: i32) -> bool {
    http_status == 200 && !matches!(code, 0 | 1 | 1000040343)
}

fn handshake_error_is_fatal(status: Option<&str>, auth_code: Option<&str>) -> bool {
    status == Some("403") || (status == Some("514") && auth_code == Some("1000040350"))
}

async fn fetch_endpoint(
    app_id: &str,
    app_secret: &str,
    fatal_error: &mut bool,
) -> Result<(String, ClientConfig), String> {
    let builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
    let client =
        proxy_config::managed_client(builder, ENDPOINT_URL).map_err(|error| error.to_string())?;

    let resp = client
        .post(ENDPOINT_URL)
        .json(&serde_json::json!({ "AppID": app_id, "AppSecret": app_secret }))
        .send()
        .await
        .map_err(|e| format!("ws endpoint request failed: {e}"))?;
    let status = resp.status().as_u16();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("ws endpoint body read failed: {e}"))?;

    if status != 200 {
        return Err(format!("ws endpoint HTTP {status}"));
    }
    let parsed: EndpointResp = serde_json::from_str(&body)
        .map_err(|e| format!("ws endpoint parse failed: {e}: {body}"))?;
    if parsed.code != 0 {
        *fatal_error = endpoint_error_is_fatal(status, parsed.code);
        return Err(format!("ws endpoint code {}: {}", parsed.code, parsed.msg));
    }
    let data = parsed.data.ok_or("ws endpoint missing data")?;
    let url = data.url.ok_or("ws endpoint missing URL")?;
    Ok((url, data.client_config.unwrap_or_default()))
}

// ---------------------------------------------------------------------------
// Handle registry
// ---------------------------------------------------------------------------

static HANDLES: OnceLock<Mutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();

fn handles() -> &'static Mutex<HashMap<String, Arc<Notify>>> {
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_live(handle_id: &str) -> bool {
    handles().lock().contains_key(handle_id)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Open a Lark long connection for `adapter_id` (credentials read from the OS
/// keyring). Returns a stable handle id. The connection self-reconnects with
/// back-off until `close(id)` is called.
pub async fn open(emitter: Arc<dyn EventEmitter>, adapter_id: String) -> Result<String, String> {
    open_with_handle(emitter, adapter_id, Uuid::new_v4().to_string()).await
}

/// Open a Lark long connection using a caller-preallocated UUID handle so the
/// TS consumer can register `/event` and `/close` listeners before dialing
/// (eliminating the open-before-subscribe drop window, F01).
pub async fn open_with_handle(
    emitter: Arc<dyn EventEmitter>,
    adapter_id: String,
    handle_id: String,
) -> Result<String, String> {
    Uuid::parse_str(&handle_id).map_err(|_| "Lark WS handle id must be a UUID".to_string())?;
    let app_id = super::keyring::get(&adapter_id, "appId")?.unwrap_or_default();
    let app_secret = super::keyring::get(&adapter_id, "appSecret")?.unwrap_or_default();
    if app_id.is_empty() || app_secret.is_empty() {
        log::warn!(
            "[lark-ws] open aborted: appId/appSecret not in keyring for adapter {adapter_id}"
        );
        return Err("Lark appId/appSecret not configured in keyring".into());
    }

    log::info!("[lark-ws] open requested adapter={adapter_id} handle={handle_id}");
    let cancel = Arc::new(Notify::new());
    {
        let mut live = handles().lock();
        if live.contains_key(&handle_id) {
            return Err(format!("Lark WS handle id already in use: {handle_id}"));
        }
        live.insert(handle_id.clone(), cancel.clone());
    }

    let hid = handle_id.clone();
    tokio::spawn(async move {
        let mut policy = ConnectionPolicy::default();
        while is_live(&hid) {
            let result = tokio::select! {
                _ = cancel.notified() => break,
                result = connect_and_run(emitter.as_ref(), &hid, &app_id, &app_secret, &cancel, &mut policy) => result,
            };
            let disconnect_reason = match &result {
                Err(e) => {
                    log::warn!("[lark-ws] {hid} connection ended: {e}");
                    e.clone()
                }
                Ok(()) => "connection closed".to_string(),
            };
            if !is_live(&hid)
                || policy.fatal_error
                || !policy.config.can_reconnect(policy.reconnect_attempts)
            {
                break;
            }
            emit_ws_reconnecting(
                emitter.as_ref(),
                &hid,
                policy.reconnect_attempts.saturating_add(1),
                &disconnect_reason,
            );
            // The endpoint (and subsequent PONGs) controls retry policy.
            // Jitter precedes the first retry; subsequent failures use the
            // configured fixed interval, as in the official SDK.
            let delay = if policy.reconnect_attempts == 0 {
                Duration::from_secs_f64(
                    rand::random::<f64>() * policy.config.reconnect_nonce.max(0) as f64,
                )
            } else {
                Duration::from_secs(policy.config.reconnect_interval.max(0) as u64)
            };
            tokio::select! {
                _ = cancel.notified() => break,
                _ = tokio::time::sleep(delay) => {}
            }
            policy.reconnect_attempts = policy.reconnect_attempts.saturating_add(1);
        }
        emitter.emit(
            &format!("connectors://lark-ws/{hid}/close"),
            serde_json::Value::Null,
        );
        handles().lock().remove(&hid);
    });

    Ok(handle_id)
}

/// Cancel the reconnect loop and drop the socket for `handle_id`.
pub async fn close(handle_id: &str) -> Result<(), String> {
    if let Some(cancel) = handles().lock().remove(handle_id) {
        cancel.notify_waiters();
    }
    Ok(())
}

/// Cancel **every** live Lark long-connection and return how many were closed.
///
/// The bootstrap counterpart to [`ws_client::close_all`](super::ws_client::close_all):
/// Feishu's reconnect loop self-heals forever until an explicit `close`, so a
/// webview hard reload (whose JS cleanup never fires the per-handle close)
/// otherwise leaks a self-reconnecting connection per reload. Mirrors
/// [`close`]'s drain-then-`notify_waiters` semantics for the whole registry.
pub fn close_all() -> usize {
    let cancels: Vec<Arc<Notify>> = {
        let mut map = handles().lock();
        map.drain().map(|(_, c)| c).collect()
    };
    let count = cancels.len();
    for cancel in cancels {
        cancel.notify_waiters();
    }
    count
}

/// One connect → read-until-close cycle. Returns `Ok(())` on a cancel-driven
/// shutdown, `Err` on a transport failure (so the caller backs off + retries).
async fn connect_and_run(
    emitter: &dyn EventEmitter,
    handle_id: &str,
    app_id: &str,
    app_secret: &str,
    cancel: &Notify,
    policy: &mut ConnectionPolicy,
) -> Result<(), String> {
    policy.fatal_error = false;
    let (url, cfg) = fetch_endpoint(app_id, app_secret, &mut policy.fatal_error).await?;
    policy.config = cfg;
    let service_id = endpoint_service_id(&url)?;
    log::info!("[lark-ws] {handle_id} endpoint resolved, dialing");

    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let request = url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid WS URL: {e}"))?;
    let ws_stream = ws_client::dial(&url, request).await.map_err(|error| {
        if let Some(headers) = &error.refusal {
            let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
            policy.fatal_error = handshake_error_is_fatal(
                header("handshake-status"),
                header("handshake-autherrcode"),
            );
        }
        error.message
    })?;
    log::info!("[lark-ws] {handle_id} connected (ws handshake ok), entering read loop");
    let reconnected = policy.ever_connected;
    let connected_attempt = policy.reconnect_attempts;
    policy.ever_connected = true;
    policy.reconnect_attempts = 0;
    emit_ws_connected(emitter, handle_id, reconnected, connected_attempt);
    let (sink, stream) = ws_stream.split();
    run_socket(
        emitter,
        handle_id,
        service_id,
        cancel,
        &mut policy.config,
        sink,
        stream,
        ws_client::WRITE_TIMEOUT,
    )
    .await
}

/// Serve one open socket until it ends, for whichever side ends it.
#[allow(clippy::too_many_arguments)]
async fn run_socket<W, R>(
    emitter: &dyn EventEmitter,
    handle_id: &str,
    service_id: i32,
    cancel: &Notify,
    config: &mut ClientConfig,
    mut sink: W,
    mut stream: R,
    write_timeout: Duration,
) -> Result<(), String>
where
    W: Sink<Message> + Send + Unpin + 'static,
    R: Stream<Item = Result<Message, tungstenite::Error>> + Unpin,
{
    // Single outbound pump (pings + acks). Mirrors `ws_client`'s mpsc pattern.
    let (tx, mut rx) = mpsc::channel::<Message>(64);
    let hid = handle_id.to_string();
    let pump = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            match tokio::time::timeout(write_timeout, sink.send(msg)).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => break,
                Err(_) => {
                    log::warn!("[lark-ws] {hid} write timed out; the server stopped reading");
                    break;
                }
            }
        }
    });

    // Cancellation may drop this entire connection future while dialing or
    // reading. Ensure its outbound task cannot outlive the connection.
    struct AbortPumpOnDrop(tokio::task::AbortHandle);
    impl Drop for AbortPumpOnDrop {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _pump_guard = AbortPumpOnDrop(pump.abort_handle());

    // Poll the ping timer with inbound frames so PONG configuration changes
    // take effect immediately instead of leaving a detached timer stale.
    let ping = tokio::time::sleep(Duration::ZERO);
    tokio::pin!(ping);

    let mut reasm = Reassembler::default();
    let cancelled = cancel.notified();
    tokio::pin!(cancelled);

    let result = loop {
        tokio::select! {
            _ = &mut cancelled => break Ok(()),
            // The pump gave up on a write. Nothing sent from here on would
            // leave, so reconnect rather than wait for the next ping.
            _ = tx.closed() => break Err("ws writer stopped".to_string()),
            _ = &mut ping => {
                if tx.send(Message::Binary(ping_frame(service_id).encode_to_vec().into())).await.is_err() {
                    break Err("ws writer stopped".to_string());
                }
                ping.as_mut().reset(tokio::time::Instant::now() + config.ping_duration());
            },
            item = stream.next() => {
                match item {
                    Some(Ok(Message::Binary(bytes))) => {
                        match Frame::decode(bytes.as_ref()) {
                            Ok(frame) => {
                                match apply_control_config(&frame, config) {
                                    Ok(true) => ping.as_mut().reset(tokio::time::Instant::now() + config.ping_duration()),
                                    Ok(false) => {},
                                    Err(e) => log::warn!("[lark-ws] {handle_id} {e}"),
                                }
                                handle_frame(emitter, handle_id, frame, &mut reasm, &tx).await;
                            },
                            Err(e) => {
                                // Elevated from debug: a decode failure on a real
                                // inbound frame is the silent drop we must see. The
                                // hex head lets us reverse the wire layout when the
                                // hand-rolled pbbp2 tags disagree with the server.
                                let head: String = bytes
                                    .iter()
                                    .take(64)
                                    .map(|b| format!("{b:02x}"))
                                    .collect();
                                log::warn!(
                                    "[lark-ws] {handle_id} frame decode FAILED ({} bytes): {e}; head={head}",
                                    bytes.len()
                                );
                            }
                        }
                    }
                    // WS-level control ping (distinct from Feishu's app-level
                    // ping Frame) — answer to keep tungstenite's state happy.
                    Some(Ok(Message::Ping(p))) => {
                        let _ = tx.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(c))) => {
                        log::warn!("[lark-ws] {handle_id} ws closed by server: {c:?}");
                        break Err("ws closed by server".to_string());
                    }
                    Some(Ok(Message::Text(t))) => {
                        log::warn!(
                            "[lark-ws] {handle_id} recv unexpected TEXT frame ({} bytes) — events are protobuf Binary, not Text",
                            t.len()
                        );
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break Err(format!("ws read error: {e}")),
                    None => break Err("ws stream ended".to_string()),
                }
            }
        }
    };

    drop(tx);
    pump.abort();
    let _ = pump.await;
    result
}

/// Dispatch data frames after the connection loop has applied control configuration.
async fn handle_frame(
    emitter: &dyn EventEmitter,
    handle_id: &str,
    frame: Frame,
    reasm: &mut Reassembler,
    tx: &mpsc::Sender<Message>,
) {
    // Per-frame trace (debug): method + headers of every decoded frame. Kept at
    // debug so it is available when diagnosing (a data event with an unexpected
    // `type`, or headers that misparse to an empty `type`) without spamming the
    // INFO log. A genuine decode FAILURE is logged at WARN in the read loop.
    log::debug!(
        "[lark-ws] {handle_id} frame recv: method={} type={:?} msg_id={:?} sum={:?} seq={:?} enc={:?}",
        frame.method,
        frame.header(H_TYPE),
        frame.header(H_MESSAGE_ID),
        frame.header(H_SUM),
        frame.header(H_SEQ),
        frame.payload_encoding,
    );
    if frame.method == METHOD_CONTROL {
        // PONG configuration is applied by the connection loop before dispatch.
        return;
    }
    if frame.method != METHOD_DATA {
        return;
    }

    let started = Instant::now();
    let msg_type = frame.header(H_TYPE).unwrap_or("").to_string();
    let message_id = frame.header(H_MESSAGE_ID).unwrap_or("").to_string();
    let sum: usize = frame
        .header(H_SUM)
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    let seq: usize = frame
        .header(H_SEQ)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let full = if sum <= 1 {
        Some(frame.payload.clone())
    } else {
        match reasm.combine(&message_id, seq, sum, frame.payload.clone()) {
            Ok(combined) => combined,
            Err(reason) => {
                log::warn!(
                    "[lark-ws] {handle_id} reassembly rejected (msg_id={message_id} seq={seq} sum={sum}): {reason}"
                );
                let ack = build_ack_with_code(frame, started.elapsed().as_millis() as i64, 500);
                let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
                return;
            }
        }
    };

    // Only emit + ack once the whole message has arrived (matches the SDK,
    // which runs the handler and acks on completion, not per chunk).
    if let Some(payload) = full {
        let payload = match maybe_inflate(&frame.payload_encoding, payload) {
            Ok(bytes) => bytes,
            Err(reason) => {
                log::warn!(
                    "[lark-ws] {handle_id} payload decode rejected (type={msg_type} enc={}): {reason}",
                    frame.payload_encoding
                );
                let ack = build_ack_with_code(frame, started.elapsed().as_millis() as i64, 500);
                let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
                return;
            }
        };
        let mut envelope = serde_json::from_slice::<serde_json::Value>(&payload).ok();
        let is_card_callback = envelope.as_ref().is_some_and(|envelope| {
            envelope.is_object()
                && (msg_type == T_CARD || lark_callback_reply::is_card_callback(envelope))
        });
        if is_card_callback {
            let (callback_id, reply) = lark_callback_reply::register();
            let envelope = envelope
                .as_mut()
                .expect("card callback has a JSON envelope");
            if let Some(map) = envelope.as_object_mut() {
                map.remove(lark_callback_reply::CALLBACK_ID_FIELD);
                map.remove(lark_callback_reply::INGEST_ACK_ID_FIELD);
            }
            envelope[lark_callback_reply::CALLBACK_ID_FIELD] = callback_id.into();
            emitter.emit(
                &format!("connectors://lark-ws/{handle_id}/event"),
                serde_json::Value::String(envelope.to_string()),
            );
            let tx = tx.clone();
            tokio::spawn(async move {
                // The socket's outbound receiver closes when its pump stops.
                // Dropping the pending reply then also removes its registry entry.
                let outcome = tokio::select! {
                    _ = tx.closed() => return,
                    outcome = reply.receive_callback() => outcome,
                };
                let ack = match outcome {
                    lark_callback_reply::CallbackReply::Response(response) => {
                        build_callback_ack(frame, started.elapsed().as_millis() as i64, response)
                    }
                    lark_callback_reply::CallbackReply::Retry
                    | lark_callback_reply::CallbackReply::TimedOut => {
                        build_ack_with_code(frame, started.elapsed().as_millis() as i64, 500)
                    }
                };
                let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
            });
            return;
        }
        if msg_type == T_EVENT || msg_type == T_CARD {
            if let Some(ref mut obj) = envelope {
                if let Some(map) = obj.as_object_mut() {
                    map.remove(lark_callback_reply::CALLBACK_ID_FIELD);
                    map.remove(lark_callback_reply::INGEST_ACK_ID_FIELD);
                    let (ack_id, reply) = lark_callback_reply::register();
                    map.insert(
                        lark_callback_reply::INGEST_ACK_ID_FIELD.to_string(),
                        ack_id.into(),
                    );
                    log::info!(
                        "[lark-ws] {handle_id} event frame received (type={msg_type}) → emitting (awaiting durable ack)"
                    );
                    emitter.emit(
                        &format!("connectors://lark-ws/{handle_id}/event"),
                        serde_json::Value::String(obj.to_string()),
                    );
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        let accepted = tokio::select! {
                            _ = tx.closed() => return,
                            accepted = reply.receive_ack() => accepted,
                        };
                        let code = if accepted { 200 } else { 500 };
                        let ack =
                            build_ack_with_code(frame, started.elapsed().as_millis() as i64, code);
                        let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
                    });
                    return;
                }
            }
            log::warn!(
                "[lark-ws] {handle_id} malformed non-object event payload (type={msg_type}, {} bytes) — returning 500",
                payload.len()
            );
            let ack = build_ack_with_code(frame, started.elapsed().as_millis() as i64, 500);
            let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
            return;
        }
        let ack = build_ack(frame, started.elapsed().as_millis() as i64);
        let _ = tx.send(Message::Binary(ack.encode_to_vec().into())).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::axum_app::EventEmitter;
    use parking_lot::Mutex as ParkingMutex;

    #[derive(Default)]
    struct RecordingEmitter {
        events: ParkingMutex<Vec<(String, serde_json::Value)>>,
    }

    impl EventEmitter for RecordingEmitter {
        fn emit(&self, topic: &str, payload: serde_json::Value) {
            self.events.lock().push((topic.to_string(), payload));
        }
    }

    fn card_frame(kind: &str, event_type: &str) -> Frame {
        Frame {
            seqid: 17,
            method: METHOD_DATA,
            headers: vec![Header { key: H_TYPE.into(), value: kind.into() }],
            payload: serde_json::json!({"header": {"event_type": event_type}, "event": {"action": {"value": "approve"}}})
                .to_string().into_bytes(),
            ..Default::default()
        }
    }

    fn emitted_callback_id(emitter: &RecordingEmitter) -> String {
        let events = emitter.events.lock();
        let envelope: serde_json::Value =
            serde_json::from_str(events[0].1.as_str().unwrap()).unwrap();
        envelope[lark_callback_reply::CALLBACK_ID_FIELD]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn emitted_ingest_ack_id(emitter: &RecordingEmitter, index: usize) -> String {
        let events = emitter.events.lock();
        let envelope: serde_json::Value =
            serde_json::from_str(events[index].1.as_str().unwrap()).unwrap();
        envelope[lark_callback_reply::INGEST_ACK_ID_FIELD]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn receive_ack(rx: &mut mpsc::Receiver<Message>) -> Frame {
        let Message::Binary(bytes) = tokio::time::timeout(Duration::from_secs(4), rx.recv())
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("ack must be a binary frame");
        };
        Frame::decode(bytes.as_ref()).unwrap()
    }

    fn callback_ack_reply(ack: &Frame) -> serde_json::Value {
        let payload: serde_json::Value = serde_json::from_slice(&ack.payload).unwrap();
        assert_eq!(payload["code"], 200);
        assert_eq!(payload["headers"], serde_json::json!({}));
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload["data"].as_str().unwrap())
            .unwrap();
        serde_json::from_slice(&decoded).unwrap()
    }

    #[tokio::test]
    async fn card_frame_returns_base64_reply_without_blocking_later_frames() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(2);
        tokio::time::timeout(
            Duration::from_millis(100),
            handle_frame(
                &emitter,
                "lark-card",
                card_frame(T_CARD, "card.action.trigger"),
                &mut reassembler,
                &tx,
            ),
        )
        .await
        .expect("callback must not block the read loop while waiting for TypeScript");
        assert!(rx.try_recv().is_err(), "card ack waits for its reply");

        let ordinary = Frame {
            seqid: 18,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_TYPE.into(),
                value: T_EVENT.into(),
            }],
            payload: br#"{"event":"message"}"#.to_vec(),
            ..Default::default()
        };
        handle_frame(&emitter, "lark-card", ordinary, &mut reassembler, &tx).await;
        assert!(
            rx.try_recv().is_err(),
            "ordinary event ack waits for durable TS ingest ack"
        );
        assert!(lark_callback_reply::respond(
            &emitted_ingest_ack_id(&emitter, 1),
            serde_json::json!({ "ack": true })
        ));
        let ordinary_ack = receive_ack(&mut rx).await;
        assert_eq!(ordinary_ack.seqid, 18);
        let ordinary_payload =
            serde_json::from_slice::<serde_json::Value>(&ordinary_ack.payload).unwrap();
        assert_eq!(ordinary_payload["code"], 200);
        assert_eq!(ordinary_payload["data"], serde_json::Value::Null);

        let response = serde_json::json!({"toast": {"type": "success", "content": "Approved"}});
        assert!(lark_callback_reply::respond(
            &emitted_callback_id(&emitter),
            response.clone()
        ));
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 17);
        assert!(ack.header(H_BIZ_RT).is_some());
        assert_eq!(callback_ack_reply(&ack), response);
    }

    #[tokio::test]
    async fn card_event_types_are_recognized_regardless_of_frame_type() {
        for event_type in [
            "card.action.trigger",
            "im.interactive_message.action_triggered_v1",
        ] {
            let emitter = RecordingEmitter::default();
            let mut reassembler = Reassembler::default();
            let (tx, mut rx) = mpsc::channel(1);
            handle_frame(
                &emitter,
                "lark-card",
                card_frame("other", event_type),
                &mut reassembler,
                &tx,
            )
            .await;
            let response = serde_json::json!({"toast": {"type": "info", "content": "Received"}});
            assert!(lark_callback_reply::respond(
                &emitted_callback_id(&emitter),
                response.clone()
            ));
            assert_eq!(callback_ack_reply(&receive_ack(&mut rx).await), response);
        }
    }

    #[tokio::test]
    async fn card_frame_timeout_requests_retry() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(1);
        handle_frame(
            &emitter,
            "lark-card",
            card_frame(T_CARD, "card.action.trigger"),
            &mut reassembler,
            &tx,
        )
        .await;
        let id = emitted_callback_id(&emitter);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&receive_ack(&mut rx).await.payload)
                .unwrap()["code"],
            500
        );
        assert!(!lark_callback_reply::respond(&id, serde_json::json!({})));
    }

    #[tokio::test]
    async fn card_frame_pending_reply_is_dropped_when_connection_closes() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, rx) = mpsc::channel(1);
        handle_frame(
            &emitter,
            "lark-card",
            card_frame(T_CARD, "card.action.trigger"),
            &mut reassembler,
            &tx,
        )
        .await;
        let id = emitted_callback_id(&emitter);
        drop(rx);
        tokio::task::yield_now().await;
        assert!(!lark_callback_reply::respond(&id, serde_json::json!({})));
    }

    #[tokio::test]
    async fn chunked_card_callback_is_registered_only_after_reassembly() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(1);
        let mut frame = card_frame(T_CARD, "card.action.trigger");
        let payload = frame.payload.clone();
        let midpoint = payload.len() / 2;
        frame.set_header(H_SUM, "2".into());
        frame.set_header(H_MESSAGE_ID, "chunked-card".into());
        frame.set_header(H_SEQ, "0".into());
        frame.payload = payload[..midpoint].to_vec();
        handle_frame(&emitter, "lark-card", frame.clone(), &mut reassembler, &tx).await;
        assert!(emitter.events.lock().is_empty());
        assert!(rx.try_recv().is_err());
        frame.set_header(H_SEQ, "1".into());
        frame.payload = payload[midpoint..].to_vec();
        handle_frame(&emitter, "lark-card", frame, &mut reassembler, &tx).await;
        assert!(lark_callback_reply::respond(
            &emitted_callback_id(&emitter),
            serde_json::json!({})
        ));
        assert_eq!(
            callback_ack_reply(&receive_ack(&mut rx).await),
            serde_json::json!({})
        );
    }

    #[tokio::test]
    async fn data_frame_preserves_event_topic_and_string_payload() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(1);
        let frame = Frame {
            seqid: 1,
            logid: 2,
            service: 3,
            method: METHOD_DATA,
            headers: vec![
                Header {
                    key: H_TYPE.into(),
                    value: T_EVENT.into(),
                },
                Header {
                    key: H_MESSAGE_ID.into(),
                    value: "message-1".into(),
                },
            ],
            payload_encoding: String::new(),
            payload_type: "json".into(),
            payload: br#"{"event":"message"}"#.to_vec(),
        };

        handle_frame(&emitter, "handle-1", frame, &mut reassembler, &tx).await;

        let ack_id = {
            let events = emitter.events.lock();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].0, "connectors://lark-ws/handle-1/event");
            let parsed: serde_json::Value =
                serde_json::from_str(events[0].1.as_str().unwrap()).unwrap();
            assert_eq!(parsed["event"], "message");
            parsed[lark_callback_reply::INGEST_ACK_ID_FIELD]
                .as_str()
                .expect("ingest ack id stamped")
                .to_string()
        };
        assert!(
            rx.try_recv().is_err(),
            "ordinary event must not ACK before TS confirms persistence"
        );
        assert!(lark_callback_reply::respond(
            &ack_id,
            serde_json::json!({ "ack": true })
        ));
        let ack = receive_ack(&mut rx).await;
        let ack_body: serde_json::Value = serde_json::from_slice(&ack.payload).unwrap();
        assert_eq!(ack_body["code"], 200);
    }

    #[tokio::test]
    async fn event_frame_nack_and_timeout_send_500_ack() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(2);
        let nack_frame = Frame {
            seqid: 21,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_TYPE.into(),
                value: T_EVENT.into(),
            }],
            payload: br#"{"event":"nack"}"#.to_vec(),
            ..Default::default()
        };
        handle_frame(&emitter, "handle-nack", nack_frame, &mut reassembler, &tx).await;
        assert!(lark_callback_reply::respond(
            &emitted_ingest_ack_id(&emitter, 0),
            serde_json::json!({ "ack": false })
        ));
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 21);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap()["code"],
            500
        );

        let timeout_frame = Frame {
            seqid: 22,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_TYPE.into(),
                value: T_EVENT.into(),
            }],
            payload: br#"{"event":"timeout"}"#.to_vec(),
            ..Default::default()
        };
        handle_frame(
            &emitter,
            "handle-nack",
            timeout_frame,
            &mut reassembler,
            &tx,
        )
        .await;
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 22);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap()["code"],
            500
        );
    }

    /// A socket whose peer upgraded and then stopped reading.
    struct StalledSink;
    impl Sink<Message> for StalledSink {
        type Error = tungstenite::Error;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Ok(())
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
    }

    #[tokio::test]
    async fn a_server_that_stops_reading_ends_the_connection() {
        let emitter = RecordingEmitter::default();
        let cancel = Notify::new();
        let mut config = ClientConfig::default();
        // Nothing arrives and the first ping cannot leave. Without a write
        // deadline this waited for the next ping, two minutes later, and then
        // for a slot in a full queue.
        let ended = tokio::time::timeout(
            Duration::from_secs(2),
            run_socket(
                &emitter,
                "stalled",
                1,
                &cancel,
                &mut config,
                StalledSink,
                futures_util::stream::pending(),
                Duration::from_millis(20),
            ),
        )
        .await
        .expect("the connection must end on its own");
        assert_eq!(ended.unwrap_err(), "ws writer stopped");
    }

    #[tokio::test]
    async fn cancelling_does_not_wait_for_a_stalled_write() {
        let emitter = RecordingEmitter::default();
        let cancel = Notify::new();
        let mut config = ClientConfig::default();
        let run = run_socket(
            &emitter,
            "stalled-cancel",
            1,
            &cancel,
            &mut config,
            StalledSink,
            futures_util::stream::pending(),
            Duration::from_secs(60),
        );
        let stop = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel.notify_waiters();
        };
        let (ended, ()) =
            tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(run, stop) })
                .await
                .unwrap();
        assert_eq!(ended, Ok(()));
    }

    #[tokio::test]
    async fn open_with_handle_rejects_invalid_uuid() {
        let emitter = Arc::new(RecordingEmitter::default());
        let err = open_with_handle(emitter, "adapter-invalid".into(), "not-a-uuid".into())
            .await
            .unwrap_err();
        assert!(err.contains("UUID"));
    }

    #[test]
    fn frame_roundtrip_preserves_fields() {
        let frame = Frame {
            seqid: 42,
            logid: 9_876_543_210,
            service: 7,
            method: METHOD_DATA,
            headers: vec![
                Header {
                    key: H_TYPE.into(),
                    value: T_EVENT.into(),
                },
                Header {
                    key: H_MESSAGE_ID.into(),
                    value: "msg-9".into(),
                },
            ],
            payload_encoding: String::new(),
            payload_type: "json".into(),
            payload: b"{\"hello\":1}".to_vec(),
        };
        let bytes = frame.encode_to_vec();
        let decoded = Frame::decode(bytes.as_slice()).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(decoded.header(H_TYPE), Some(T_EVENT));
        assert_eq!(decoded.header(H_MESSAGE_ID), Some("msg-9"));
    }

    #[test]
    fn decodes_wire_frame_with_numeric_logid() {
        // Regression: the live server sends `logid` (tag 2) as a VARINT, not a
        // string. When this field was declared `String`, prost rejected every
        // real frame ("logid: invalid wire type: Varint (expected
        // LengthDelimited)") and all events were silently dropped. Hand-encoded
        // wire bytes (tag 2 = varint) that must now decode with headers intact.
        let bytes: &[u8] = &[
            0x08, 0x01, // tag1 seqid = 1 (varint)
            0x10, 0x01, // tag2 logid = 1 (VARINT — used to be String → decode err)
            0x20, 0x01, // tag4 method = 1 (DATA)
            0x2a, 0x0d, // tag5 headers, length 13
            0x0a, 0x04, b't', b'y', b'p', b'e', // Header.key = "type"
            0x12, 0x05, b'e', b'v', b'e', b'n', b't', // Header.value = "event"
            0x42, 0x02, b'{', b'}', // tag8 payload = "{}"
        ];
        let frame = Frame::decode(bytes).expect("wire frame with numeric logid must decode");
        assert_eq!(frame.method, METHOD_DATA);
        assert_eq!(frame.logid, 1);
        assert_eq!(frame.header(H_TYPE), Some(T_EVENT));
        assert_eq!(frame.payload, b"{}");
    }

    #[test]
    fn ping_frame_is_control_with_ping_type() {
        let f = ping_frame(42);
        assert_eq!(f.method, METHOD_CONTROL);
        assert_eq!(f.header(H_TYPE), Some(T_PING));
    }

    #[test]
    fn server_errors_retry_but_client_errors_stop_reconnecting() {
        assert!(endpoint_error_is_fatal(200, 1000040344));
        assert!(endpoint_error_is_fatal(200, 403));
        assert!(!endpoint_error_is_fatal(200, 1));
        assert!(!endpoint_error_is_fatal(200, 1000040343));
        assert!(!endpoint_error_is_fatal(503, 403));
        assert!(handshake_error_is_fatal(Some("403"), None));
        assert!(handshake_error_is_fatal(Some("514"), Some("1000040350")));
        assert!(!handshake_error_is_fatal(Some("514"), Some("other")));
        assert!(!handshake_error_is_fatal(None, None));
    }

    #[test]
    fn endpoint_service_id_is_used_in_ping() {
        let service =
            endpoint_service_id("wss://example.com/ws?device_id=d&service_id=42").unwrap();
        assert_eq!(ping_frame(service).service, 42);
        assert!(endpoint_service_id("wss://example.com/ws").is_err());
        assert!(endpoint_service_id("wss://example.com/ws?service_id=bad").is_err());
    }

    #[test]
    fn pong_updates_server_reconnect_and_ping_policy() {
        let mut cfg = ClientConfig::default();
        let frame = Frame {
            method: METHOD_CONTROL,
            headers: vec![Header { key: H_TYPE.into(), value: "pong".into() }],
            payload: br#"{"PingInterval":30,"ReconnectCount":2,"ReconnectInterval":7,"ReconnectNonce":0}"#.to_vec(),
            ..Default::default()
        };
        assert!(apply_control_config(&frame, &mut cfg).unwrap());
        assert_eq!(cfg.ping_interval, 30);
        assert_eq!(cfg.reconnect_interval, 7);
        assert_eq!(cfg.reconnect_nonce, 0);
        assert!(cfg.can_reconnect(1));
        assert!(!cfg.can_reconnect(2));
        let mut malformed = frame;
        malformed.payload = b"bad".to_vec();
        assert!(apply_control_config(&malformed, &mut cfg).is_err());
        assert_eq!(cfg.ping_interval, 30);
    }

    #[test]
    fn control_config_ignores_ping_empty_pong_and_data() {
        let mut cfg = ClientConfig::default();
        for (method, kind, payload) in [
            (METHOD_CONTROL, "ping", b"bad".as_slice()),
            (METHOD_CONTROL, "pong", b"".as_slice()),
            (METHOD_DATA, "pong", b"bad".as_slice()),
        ] {
            let frame = Frame {
                method,
                headers: vec![Header {
                    key: H_TYPE.into(),
                    value: kind.into(),
                }],
                payload: payload.to_vec(),
                ..Default::default()
            };
            assert!(!apply_control_config(&frame, &mut cfg).unwrap());
        }
        assert_eq!(cfg.ping_duration(), Duration::from_secs(120));
    }

    #[test]
    fn zero_reconnect_count_stops_and_invalid_ping_uses_default() {
        let cfg: ClientConfig =
            serde_json::from_str(r#"{"ReconnectCount":0,"PingInterval":0}"#).unwrap();
        assert!(!cfg.can_reconnect(0));
        assert_eq!(cfg.ping_duration(), Duration::from_secs(120));
        assert!(endpoint_service_id("not a URL").is_err());
    }

    #[test]
    fn config_defaults_do_not_disable_reconnect() {
        let cfg: ClientConfig = serde_json::from_str("{}").unwrap();
        assert!(cfg.can_reconnect(u32::MAX));
        assert_eq!(cfg.ping_interval, 120);
        assert_eq!(cfg.reconnect_interval, 120);
        assert_eq!(cfg.reconnect_nonce, 30);
    }

    #[test]
    fn build_ack_sets_200_and_biz_rt_keeping_seqid() {
        let inbound = Frame {
            seqid: 1234,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_MESSAGE_ID.into(),
                value: "m1".into(),
            }],
            payload: b"original".to_vec(),
            payload_encoding: "gzip".into(),
            ..Default::default()
        };
        let ack = build_ack(inbound, 5);
        assert_eq!(ack.seqid, 1234);
        assert_eq!(ack.header(H_BIZ_RT), Some("5"));
        assert_eq!(ack.payload_encoding, "");
        let v: serde_json::Value = serde_json::from_slice(&ack.payload).unwrap();
        assert_eq!(v["code"], 200);
    }

    #[test]
    fn reassembler_single_chunk_is_immediate_via_handler_path() {
        // sum<=1 is handled inline in handle_frame; verify combine handles the
        // sum==1 edge too (used when a server still sets sum=1 explicitly).
        let mut r = Reassembler::default();
        assert_eq!(
            r.combine("m", 0, 1, b"abc".to_vec()),
            Ok(Some(b"abc".to_vec()))
        );
    }

    #[test]
    fn reassembler_concatenates_in_seq_order_regardless_of_arrival() {
        let mut r = Reassembler::default();
        assert_eq!(r.combine("m", 2, 3, b"C".to_vec()), Ok(None));
        assert_eq!(r.combine("m", 0, 3, b"A".to_vec()), Ok(None));
        assert_eq!(
            r.combine("m", 1, 3, b"B".to_vec()),
            Ok(Some(b"ABC".to_vec()))
        );
    }

    #[test]
    fn reassembler_keeps_distinct_messages_separate() {
        let mut r = Reassembler::default();
        assert_eq!(r.combine("a", 0, 2, b"a0".to_vec()), Ok(None));
        assert_eq!(
            r.combine("b", 0, 1, b"b0".to_vec()),
            Ok(Some(b"b0".to_vec()))
        );
        assert_eq!(
            r.combine("a", 1, 2, b"a1".to_vec()),
            Ok(Some(b"a0a1".to_vec()))
        );
    }

    #[test]
    fn reassembler_enforces_chunk_and_byte_limits() {
        let mut r = Reassembler::default();
        assert!(r.combine("", 0, 2, b"a".to_vec()).is_err());
        assert!(r
            .combine(
                "too-many-chunks",
                0,
                MAX_REASSEMBLY_CHUNKS + 1,
                b"a".to_vec()
            )
            .is_err());
        assert!(r.combine("bad-seq", 2, 2, b"a".to_vec()).is_err());
        // Single message exceeding MAX_DECOMPRESSED_BYTES is rejected and evicted.
        assert_eq!(
            r.combine("big", 0, 2, vec![0u8; MAX_DECOMPRESSED_BYTES]),
            Ok(None)
        );
        assert!(r.combine("big", 1, 2, vec![0u8; 1]).is_err());
        assert_eq!(r.total_bytes, 0);
        // Message table cap rejects new incomplete entries beyond MAX_REASSEMBLY_MESSAGES.
        for i in 0..MAX_REASSEMBLY_MESSAGES {
            assert_eq!(r.combine(&format!("m-{i}"), 0, 2, vec![1u8]), Ok(None));
        }
        assert!(r.combine("m-overflow", 0, 2, vec![1u8]).is_err());
    }

    #[test]
    fn maybe_inflate_roundtrips_gzip_rejects_corrupt_and_caps_zip_bomb() {
        use std::io::Write;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(b"payload-body").unwrap();
        let gz = enc.finish().unwrap();
        assert_eq!(maybe_inflate("gzip", gz), Ok(b"payload-body".to_vec()));
        assert_eq!(maybe_inflate("", b"raw".to_vec()), Ok(b"raw".to_vec()));
        // Corrupt gzip must error rather than falling back to raw bytes (A15).
        assert!(maybe_inflate("gzip", b"not-gzip".to_vec()).is_err());
        // Oversized decompressed gzip stream must error before unbounded allocation.
        let mut bomb = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        bomb.write_all(&vec![b'a'; MAX_DECOMPRESSED_BYTES + 16])
            .unwrap();
        let bomb_gz = bomb.finish().unwrap();
        assert!(maybe_inflate("gzip", bomb_gz).is_err());
    }

    #[tokio::test]
    async fn handle_frame_returns_500_on_corrupt_gzip_malformed_json_and_card_retry() {
        let emitter = RecordingEmitter::default();
        let mut reassembler = Reassembler::default();
        let (tx, mut rx) = mpsc::channel(4);

        // Corrupt gzip payload → 500 ACK, not emitted.
        let bad_gzip = Frame {
            seqid: 31,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_TYPE.into(),
                value: T_EVENT.into(),
            }],
            payload_encoding: "gzip".into(),
            payload: b"not-valid-gzip".to_vec(),
            ..Default::default()
        };
        handle_frame(&emitter, "h-err", bad_gzip, &mut reassembler, &tx).await;
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 31);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap()["code"],
            500
        );
        assert!(emitter.events.lock().is_empty());

        // Malformed JSON event → 500 ACK, not 200.
        let bad_json = Frame {
            seqid: 32,
            method: METHOD_DATA,
            headers: vec![Header {
                key: H_TYPE.into(),
                value: T_EVENT.into(),
            }],
            payload: b"{not-json".to_vec(),
            ..Default::default()
        };
        handle_frame(&emitter, "h-err", bad_json, &mut reassembler, &tx).await;
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 32);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap()["code"],
            500
        );
        assert!(emitter.events.lock().is_empty());

        // Card callback retry signal → 500 ACK (A07).
        handle_frame(
            &emitter,
            "h-err",
            card_frame(T_CARD, "card.action.trigger"),
            &mut reassembler,
            &tx,
        )
        .await;
        assert!(lark_callback_reply::respond(
            &emitted_callback_id(&emitter),
            serde_json::json!({ lark_callback_reply::RETRY_SIGNAL_FIELD: true })
        ));
        let ack = receive_ack(&mut rx).await;
        assert_eq!(ack.seqid, 17);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap()["code"],
            500
        );
    }

    #[test]
    fn ws_status_helpers_emit_connected_and_reconnecting_events() {
        let emitter = RecordingEmitter::default();
        emit_ws_connected(&emitter, "h-stat", false, 0);
        emit_ws_reconnecting(&emitter, "h-stat", 1, "ws closed");
        emit_ws_connected(&emitter, "h-stat", true, 1);

        let events = emitter.events.lock();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].0, "connectors://lark-ws/h-stat/status");
        assert_eq!(
            events[0].1,
            serde_json::json!({ "state": "connected", "reconnected": false, "attempt": 0 })
        );
        assert_eq!(
            events[1].1,
            serde_json::json!({ "state": "reconnecting", "attempt": 1, "reason": "ws closed" })
        );
        assert_eq!(
            events[2].1,
            serde_json::json!({ "state": "connected", "reconnected": true, "attempt": 1 })
        );
    }

    #[test]
    fn close_all_cancels_every_connection() {
        // Reap any residue so the count is deterministic under shared statics.
        close_all();
        {
            let mut map = handles().lock();
            map.insert("h1".into(), Arc::new(Notify::new()));
            map.insert("h2".into(), Arc::new(Notify::new()));
        }
        assert!(is_live("h1"));
        let closed = close_all();
        assert_eq!(closed, 2);
        assert!(!is_live("h1"));
        assert!(!is_live("h2"));
        assert!(handles().lock().is_empty());
    }

    #[test]
    fn endpoint_resp_parses_feishu_shape() {
        let body = r#"{"code":0,"msg":"ok","data":{"URL":"wss://x/y?device_id=d&service_id=s","ClientConfig":{"PingInterval":120}}}"#;
        let parsed: EndpointResp = serde_json::from_str(body).unwrap();
        assert_eq!(parsed.code, 0);
        let data = parsed.data.unwrap();
        assert_eq!(
            data.url.as_deref(),
            Some("wss://x/y?device_id=d&service_id=s")
        );
        assert_eq!(data.client_config.unwrap().ping_interval, 120);
    }
}
